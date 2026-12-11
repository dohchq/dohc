// Cross-engine fixture generator for the R11a durable Y.Doc layer.
//
// Produces real yjs 13.6.30 update lineages + yjs-computed expectations that the
// Rust durable pipeline must converge on. This is the non-tautological
// cross-engine oracle (fixtures from real yjs, not Rust round-tripped) — the
// same pattern the yrs interop harness uses. Regenerate with:
//
//   node crates/dohc-engine-collab/tests/fixtures/gen-fixtures.mjs
//   DOHC_FIXTURE_OUT=<directory> node crates/dohc-engine-collab/tests/fixtures/gen-fixtures.mjs
//
// yjs is resolved from the workspace node_modules (pnpm; version pinned by
// crates/yrs-interop/scripts/package.json → yjs 13.6.30, the audited interop
// pair). Fixtures are committed so the Rust test is self-contained.

import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import { dirname, join, resolve } from "node:path";
import { mkdirSync, readFileSync, writeFileSync, readdirSync, unlinkSync } from "node:fs";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, "../../../..");
const outputDir = process.env.DOHC_FIXTURE_OUT
  ? resolve(process.env.DOHC_FIXTURE_OUT)
  : here;
mkdirSync(outputDir, { recursive: true });
// yjs lives in the pnpm node_modules of the working checkout. When this runs
// from a git worktree (no node_modules of its own) fall back to the shared main
// checkout three levels up (`<main>/.claude/worktrees/<wt>/`), or an override.
const bases = [
  process.env.DOHC_YJS_BASE,
  repoRoot,
  join(repoRoot, "crates/yrs-interop/scripts"),
  join(repoRoot, "../../.."),
  join(repoRoot, "../../../crates/yrs-interop/scripts"),
].filter(Boolean);
const require = createRequire(join(repoRoot, "package.json"));
let yjsPath = null;
let yjsBase = null;
for (const base of bases) {
  try {
    yjsPath = require.resolve("yjs", { paths: [base] });
    yjsBase = base;
    break;
  } catch {
    /* try next base */
  }
}
if (!yjsPath) {
  throw new Error(
    `could not resolve yjs from any base:\n${bases.join("\n")}\nrun 'pnpm install --filter @dohc/yrs-interop-scripts...' or set DOHC_YJS_BASE`,
  );
}

const tsxBases = [
  repoRoot,
  join(repoRoot, "node_modules/.pnpm"),
  yjsBase,
].filter(Boolean);
let tsxApiPath = null;
for (const base of tsxBases) {
  try {
    tsxApiPath = require.resolve("tsx/esm/api", { paths: [base] });
    break;
  } catch {
    /* try next base */
  }
}
if (!tsxApiPath) {
  throw new Error(
    `could not resolve tsx/esm/api from any base:\n${tsxBases.join("\n")}\nrun 'pnpm install --offline --frozen-lockfile' before regenerating projection fixtures`,
  );
}
const { register } = await import(pathToFileURL(tsxApiPath).href);
const projectionUrl = pathToFileURL(
  join(repoRoot, "packages/ydoc-projection/src/index.ts"),
).href;
const unregisterTsx = register();
const { yDocToMarkdown } = await import(projectionUrl);
// These fixtures pin the Rust format-1 reader that rebuilds an old note, so they still build format 1.
const { formatOneNote, formatOneSchema } = await import(
  pathToFileURL(join(repoRoot, "packages/ydoc-projection/src/import-export.ts")).href
);
const { getDohcYDocBodyFragment } = await import(
  pathToFileURL(join(repoRoot, "packages/ydoc-projection/src/body-fragment.ts")).href
);
const Y = await import(pathToFileURL(join(dirname(yjsPath), "yjs.mjs")).href);
await unregisterTsx();
// marked as the projection package pins it, 17.0.6.
const markedPath = createRequire(
  join(repoRoot, "packages/ydoc-projection/package.json"),
).resolve("marked");
const marked = await import(pathToFileURL(markedPath).href);

const b64 = (u8) => Buffer.from(u8).toString("base64");

// Deterministic PRNG (mulberry32) so regeneration is byte-stable per seed.
function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// A pool of strings spanning ASCII, CJK, emoji (surrogate pairs), RTL, combining.
const POOL = [
  "hello ",
  "world",
  "café",
  "日本語",
  "😀🎉",
  "مرحبا",
  "á", // combining acute
  "\ttab",
  "line\ncont",
  "Zürich",
  "naïve",
  "𝔘𝔫𝔦",
];

// Capture one incremental update per transaction (mirrors one durable append).
function capture(doc, edit) {
  const before = Y.encodeStateVector(doc);
  edit();
  return b64(Y.encodeStateAsUpdate(doc, before));
}

// Valid UTF-16 code-point boundary offsets of a string (0, then after each code
// point). A real editor never edits inside a surrogate pair; splitting one
// creates a lone surrogate yjs keeps but Rust cannot represent (binding
// constraint 3), which the surrogateProbe fixture demonstrates separately. The
// main corpus stays well-formed so cross-engine convergence is exact.
function boundaries(str) {
  const out = [0];
  let u = 0;
  for (const cp of str) {
    u += cp.length; // 1 or 2 UTF-16 units
    out.push(u);
  }
  return out;
}

function makePlaintext(seed) {
  const r = rng(seed);
  const doc = new Y.Doc();
  const text = doc.getText("plainText");
  const updates = [];
  const ops = 4 + Math.floor(r() * 10);
  for (let i = 0; i < ops; i++) {
    const cur = text.toString();
    const bounds = boundaries(cur); // valid code-point boundary offsets
    if (bounds.length > 4 && r() < 0.3) {
      // Delete a whole number of code points between two boundaries.
      const bi = Math.floor(r() * (bounds.length - 2));
      const at = bounds[bi];
      const bj = bi + 1 + Math.floor(r() * Math.min(3, bounds.length - 1 - bi - 1));
      const del = bounds[bj] - at;
      updates.push(capture(doc, () => text.delete(at, del)));
    } else {
      const at = bounds[Math.floor(r() * bounds.length)];
      const s = POOL[Math.floor(r() * POOL.length)];
      updates.push(capture(doc, () => text.insert(at, s)));
    }
  }
  return {
    seed,
    contentKind: "plaintext",
    updates,
    mergedUpdateB64: b64(Y.mergeUpdates(updates.map((u) => Buffer.from(u, "base64")))),
    stateVectorB64: b64(Y.encodeStateVector(doc)),
    expected: { text: text.toString() },
  };
}

function paragraphRuns(xmlText) {
  return xmlText.toDelta().map((op) => ({
    text: typeof op.insert === "string" ? op.insert : "",
    bold: !!(op.attributes && (op.attributes.bold || op.attributes.strong)),
    italic: !!(op.attributes && (op.attributes.italic || op.attributes.em)),
  }));
}

function makeRichdoc(seed) {
  const r = rng(seed);
  const doc = new Y.Doc();
  const frag = doc.getXmlFragment("body");
  const fm = doc.getMap("frontmatter");
  const updates = [];

  // Frontmatter: simple scalars whose YAML spelling is shared by both engines.
  // Rich formatting fidelity is tested independently of the already-pinned
  // sorted-frontmatter projection.
  updates.push(capture(doc, () => fm.set("alpha", `value-${seed}`)));
  updates.push(capture(doc, () => fm.set("count", Math.floor(r() * 100))));

  const paras = 2 + Math.floor(r() * 4);
  for (let p = 0; p < paras; p++) {
    updates.push(
      capture(doc, () => {
        const el = new Y.XmlElement("paragraph");
        const t = new Y.XmlText();
        const s = POOL[Math.floor(r() * POOL.length)] + POOL[Math.floor(r() * POOL.length)];
        const attrs = {};
        if (r() < 0.4) attrs.bold = true;
        if (r() < 0.4) attrs.italic = true;
        t.insert(0, s, Object.keys(attrs).length ? attrs : undefined);
        el.insert(0, [t]);
        frag.insert(frag.length, [el]);
      }),
    );
  }
  // A follow-up formatted insert into the first paragraph, if any.
  if (frag.length > 0) {
    updates.push(
      capture(doc, () => {
        const el = frag.get(0);
        const t = el.get(0);
        t.insert(0, "X", { bold: true });
      }),
    );
  }

  const paragraphs = [];
  for (let i = 0; i < frag.length; i++) {
    const el = frag.get(i);
    const t = el.get(0);
    paragraphs.push({ runs: paragraphRuns(t) });
  }
  const frontmatter = {};
  for (const [k, v] of fm.entries()) frontmatter[k] = v;

  return {
    seed,
    contentKind: "richdoc",
    updates,
    mergedUpdateB64: b64(Y.mergeUpdates(updates.map((u) => Buffer.from(u, "base64")))),
    stateVectorB64: b64(Y.encodeStateVector(doc)),
    expected: {
      frontmatter,
      paragraphs,
      markdown: yDocToMarkdown(doc),
    },
  };
}

function xmlText(value, marks) {
  const text = new Y.XmlText();
  if (value.length > 0) text.insert(0, value, marks);
  return text;
}

function xmlRuns(runs) {
  const text = new Y.XmlText();
  let offset = 0;
  for (const [value, marks] of runs) {
    if (value.length > 0) {
      text.insert(offset, value, marks ?? {});
      offset += value.length;
    }
  }
  return text;
}

function xmlElement(name, attrs = {}, children = []) {
  const element = new Y.XmlElement(name);
  for (const [key, value] of Object.entries(attrs)) {
    element.setAttribute(key, value);
  }
  if (children.length > 0) element.insert(0, children);
  return element;
}

function paragraph(children) {
  return xmlElement(
    "paragraph",
    {},
    typeof children === "string" ? [xmlText(children)] : children,
  );
}

function tableCell(name, text, attrs = {}) {
  return xmlElement(
    name,
    { colspan: 1, rowspan: 1, ...attrs },
    [paragraph(text)],
  );
}

function tableRow(cells) {
  return xmlElement("tableRow", {}, cells);
}

function table(rows) {
  return xmlElement("table", {}, rows);
}

function directRichdoc(blocks, frontmatter = {}) {
  const doc = new Y.Doc();
  if (blocks.length > 0) doc.getXmlFragment("body").insert(0, blocks);
  for (const [key, value] of Object.entries(frontmatter)) {
    doc.getMap("frontmatter").set(key, value);
  }
  return doc;
}

const linkAttrs = (href, title = null) => ({
  href,
  target: "_blank",
  rel: "noopener noreferrer nofollow",
  class: null,
  title,
});

const RICHDOC_PROJECTION_CASES = [
  {
    name: "headings-marks",
    markdown: [
      "# **bold** *italic* ~~strike~~ `inline` ++underline++ ==highlight==",
      "",
      "## [linked **heading**](https://example.com/docs \"Docs\")",
      "",
      "### level three",
      "",
      "#### level four",
      "",
      "##### level five",
      "",
      "###### level six",
      "",
      "Combined **bold and *italic* and ~~strike~~**.",
    ].join("\n"),
  },
  {
    name: "blocks",
    markdown: [
      "paragraph with <tag> & entity  ",
      "hard break",
      "",
      "---",
      "",
      "> first paragraph with **bold**",
      ">",
      "> second paragraph",
      "> with another line",
      "",
      "> outer",
      "> > nested quote",
    ].join("\n"),
  },
  {
    name: "nested-lists",
    markdown: [
      "- first",
      "  - nested [link](notes/item)",
      "",
      "    3. deep ordered",
      "    4. next deep",
      "  - nested sibling",
      "- second",
      "",
      "3. ordered start",
      "4. ordered next",
      "   - bullet inside ordered",
      "",
      "- loose item",
      "",
      "  second paragraph in item",
    ].join("\n"),
  },
  {
    name: "task-lists",
    markdown: [
      "- [ ] open **task**",
      "- [x] completed task",
    ].join("\n"),
  },
  {
    name: "code-blocks",
    markdown: [
      "```ts",
      "const x = 1 < 2 && 3 > 2",
      "```",
      "",
      "```",
      "no language here",
      "```",
      "",
      "```rust",
      "",
      "```",
    ].join("\n"),
  },
  {
    name: "inline-atoms",
    markdown: [
      "A \\* literal, [[notes/plan|Plan]], {{atom:chart range=today}}, and $x^2 + y^2$.",
      "",
      "![alt \\[text\\]](<assets/my image.png> \"image title\")",
      "",
      "![remote](https://example.com/a(b).png)",
    ].join("\n"),
  },
  {
    name: "callouts",
    markdown: [
      "> [!info]+ Blocks inside",
      "> First **paragraph**.",
      ">",
      "> Second paragraph.",
      ">",
      "> - first",
      "> - second with [link](target)",
      ">",
      "> ```ts",
      "> const x = 1",
      "> ```",
      "",
      "> [!custom-thing]- Custom title",
      "> custom body",
    ].join("\n"),
  },
  {
    name: "tables",
    markdown: [
      "| Left | Center | Right | Default |",
      "| :--- | :---: | ---: | --- |",
      "| **bold** | 😀 | 123 | plain |",
      "| a | longer | z | last |",
    ].join("\n"),
  },
  {
    name: "math-blocks",
    markdown: [
      "$$E = mc^2$$",
      "",
      "$$",
      "\\sum_{i=0}^n i = \\frac{n(n+1)}{2}",
      "E = mc^2",
      "$$",
      "",
      "$$$$",
    ].join("\n"),
  },
  {
    name: "table-literal-pipe",
    makeDoc: () =>
      directRichdoc([
        table([
          tableRow([
            tableCell("tableHeader", "Value"),
            tableCell("tableHeader", "Other"),
          ]),
          tableRow([
            tableCell("tableCell", "left | right"),
            tableCell("tableCell", "stable"),
          ]),
        ]),
      ]),
  },
  {
    name: "code-fence-collision",
    makeDoc: () =>
      directRichdoc([
        xmlElement(
          "codeBlock",
          { language: "js" },
          [xmlText("before\n```\nafter")],
        ),
      ]),
  },
  {
    name: "inline-code-backticks",
    makeDoc: () =>
      directRichdoc([
        paragraph([
          xmlRuns([
            ["a`b", { code: {} }],
            [" / "],
            ["`edge`", { code: {} }],
            [" / "],
            [" spaced ", { code: {} }],
            [" / "],
            ["   ", { code: {} }],
          ]),
        ]),
      ]),
  },
  {
    name: "headerless-table",
    makeDoc: () =>
      directRichdoc([
        table([
          tableRow([
            tableCell("tableCell", "first"),
            tableCell("tableCell", "row"),
          ]),
          tableRow([
            tableCell("tableCell", "second"),
            tableCell("tableCell", "row"),
          ]),
        ]),
      ]),
  },
  {
    name: "nested-marks-before-inline-nodes",
    makeDoc: () =>
      directRichdoc([
        paragraph([
          xmlText("linked hard break", {
            link: linkAttrs("https://example.com/hard-break"),
            bold: {},
          }),
          xmlElement("hardBreak"),
          xmlText("after break"),
        ]),
        paragraph([
          xmlText("linked image", {
            link: linkAttrs("https://example.com/image"),
            bold: {},
          }),
          xmlElement("image", {
            src: "assets/picture.png",
            alt: "picture",
            title: null,
          }),
        ]),
      ]),
  },
  {
    name: "frontmatter-table-first",
    makeDoc: () =>
      directRichdoc(
        [
          table([
            tableRow([
              tableCell("tableHeader", "First"),
              tableCell("tableHeader", "Table"),
            ]),
            tableRow([
              tableCell("tableCell", "body"),
              tableCell("tableCell", "row"),
            ]),
          ]),
        ],
        { title: "Table first" },
      ),
  },
  {
    name: "link-delimiters",
    makeDoc: () =>
      directRichdoc([
        paragraph([
          xmlRuns([
            [
              "label ] bracket",
              { link: linkAttrs("https://example.com/a)b") },
            ],
            [" / "],
            ["space href", { link: linkAttrs("docs/my page") }],
            [" / "],
            [
              "quoted title",
              { link: linkAttrs("docs/page", 'say "hello"') },
            ],
            [" / "],
            ["escapes", { link: linkAttrs("<a\\.b(c\\", "t\\") }],
            [" / "],
            ["spaced", { link: linkAttrs("a <b> c\\d") }],
            [" / "],
            ["nested", { link: linkAttrs("a((b))", "x (y) z") }],
            [" / "],
            ["unicode", { link: linkAttrs("a\\。b\\€", "c\\。") }],
            [" / "],
            ["empty", { link: linkAttrs("", "t") }],
          ]),
        ]),
        paragraph([
          xmlRuns([
            ["a", { bold: {} }],
            ["b", { bold: {}, link: linkAttrs("x", "a)z**y") }],
            ["c", { bold: {} }],
          ]),
        ]),
        paragraph([
          xmlRuns([
            ["a", { strike: {} }],
            ["b", { strike: {}, link: linkAttrs("x", "a(z~~y") }],
            ["c", { strike: {} }],
          ]),
        ]),
        paragraph([
          xmlRuns([
            ["a[b", { link: linkAttrs("u") }],
            [" / "],
            ["x [y] z", { link: linkAttrs("u") }],
            [" / "],
            ["a [b [c] d] e", { link: linkAttrs("u") }],
            [" / "],
            ["a\\]", { link: linkAttrs("u") }],
            [" / "],
            ["a ", { link: linkAttrs("v") }],
            ["]", { code: {}, link: linkAttrs("v") }],
            [" b]", { bold: {}, link: linkAttrs("v") }],
            [" / "],
            ["a [ ", { link: linkAttrs("u") }],
            ["]", { code: {}, link: linkAttrs("u") }],
            [" ] b", { link: linkAttrs("u") }],
            [" / "],
            ["[x]", { link: linkAttrs("u") }],
            [" / "],
            ["a [ ", { link: linkAttrs("v") }],
            ["x", { code: {}, link: linkAttrs("v") }],
            ["y", { code: {} }],
            ["] b", { link: linkAttrs("v") }],
          ]),
        ]),
        paragraph([xmlRuns([[" [x]", { link: linkAttrs("u") }]])]),
        xmlElement("heading", { level: 2 }, [xmlRuns([[" [x]", { link: linkAttrs("u") }]])]),
        paragraph([xmlRuns([["p "], ["\r[x]", { link: linkAttrs("u") }]])]),
        paragraph([
          xmlRuns([
            ["p"],
            [" [x]", { link: linkAttrs("u") }],
            [" / "],
            [" [y]", { link: linkAttrs("u") }],
            [" / "],
            ["  ", { link: linkAttrs("v") }],
            ["[z]", { bold: {}, link: linkAttrs("v") }],
          ]),
        ]),
      ]),
  },
  {
    name: "image-alt-delimiter",
    makeDoc: () =>
      directRichdoc([
        paragraph([
          xmlElement("image", {
            src: "assets/image.png",
            alt: "left ] right",
            title: null,
          }),
        ]),
      ]),
  },
  {
    name: "wikilink-delimiters",
    makeDoc: () =>
      directRichdoc([
        paragraph([
          xmlElement("wikilink", {
            target: "folder|name]]tail",
            label: "label|with]]closer",
          }),
        ]),
      ]),
  },
  {
    name: "heading-leading-hash",
    makeDoc: () =>
      directRichdoc([
        xmlElement("heading", { level: 2 }, [xmlText("# starts with hash")]),
      ]),
  },
  {
    name: "paragraph-block-prefixes",
    makeDoc: () =>
      directRichdoc([
        paragraph("> not a quote"),
        paragraph("- not a list"),
        paragraph("   - indented literal list"),
        paragraph("    four-space literal paragraph"),
        paragraph("\tleading tab literal paragraph"),
        paragraph([
          xmlText("\tleading marked tab literal paragraph", { italic: {} }),
        ]),
        paragraph([
          xmlText("   ", { italic: {} }),
          xmlText(" marked spaces", { bold: {} }),
        ]),
        paragraph([
          xmlText("   "),
          xmlText("\tmarked tab", { italic: {} }),
        ]),
        paragraph([
          xmlText(
            "before\n===\n# marked heading\n- marked list\n1. marked ordered\n---\n```marked fence\n~~~marked fence\n$$marked math$$\n[label]: marked definition",
            { italic: {} },
          ),
        ]),
        paragraph("before\n==="),
        paragraph("before\n--"),
        paragraph("before\n\t==="),
        paragraph("before\n \t==="),
        paragraph("before\r---\rnext"),
        paragraph([
          xmlText("before\r\n---\r\nnext", { italic: {} }),
        ]),
        paragraph("before\n==x\nx=y\na|b\n---|text\none | two"),
        paragraph("+ not a list"),
        paragraph("* not a list"),
        paragraph("1. not an ordered list"),
        paragraph("1) not an ordered list"),
        paragraph("123456789) still literal"),
        paragraph("# not a heading"),
        paragraph("---"),
        paragraph("***"),
        paragraph("* * *"),
        paragraph("_ _ _"),
        paragraph("___"),
        paragraph("```ts"),
        paragraph("~~~ts"),
        paragraph("$$not a math block$$"),
        paragraph("[label]: not a definition"),
        paragraph("[](https://e.example \"Map<K, &#59; V>\")"),
        paragraph("before\n[](https://h.example \"kept\")"),
        paragraph("[](<https://e.example/&#59;> \"a &amp; b\")"),
        paragraph("[a]: <https://e.example/?q=&#59;>"),
        paragraph("![alt](not-an-image)"),
        xmlElement("bulletList", {}, [
          xmlElement("listItem", {}, [paragraph("- nested literal")]),
          xmlElement("listItem", {}, [paragraph("[ ] literal checkbox")]),
          xmlElement("listItem", {}, [paragraph("[x] literal checked box")]),
          xmlElement("listItem", {}, [paragraph("[X] literal checked box")]),
        ]),
        paragraph([
          xmlText("before"),
          xmlElement("hardBreak"),
          xmlText("- after a hard break"),
        ]),
      ]),
  },
  {
    name: "plain-text-mark-delimiters",
    makeDoc: () =>
      directRichdoc([
        paragraph("*stars* _underscores_ ~~tildes~~"),
      ]),
  },
  {
    name: "marked-text-delimiters",
    makeDoc: () =>
      directRichdoc([
        paragraph([
          xmlRuns([
            ["bold ** delimiter", { bold: {} }],
            [" / "],
            ["italic * delimiter", { italic: {} }],
            [" / "],
            ["strike ~~ delimiter", { strike: {} }],
            [" / "],
            ["underline ++ delimiter", { underline: {} }],
            [" / "],
            ["highlight == delimiter", { highlight: {} }],
          ]),
        ]),
      ]),
  },
  {
    name: "math-dollar-delimiters",
    makeDoc: () =>
      directRichdoc([
        paragraph([
          xmlText("inline "),
          xmlElement("mathInline", { tex: "price $5" }),
        ]),
        xmlElement("mathBlock", { tex: "left $$ right" }),
      ]),
  },
  {
    name: "callout-title-delimiter",
    makeDoc: () =>
      directRichdoc([
        xmlElement(
          "callout",
          { calloutType: "note", fold: "", title: "title ] bracket" },
          [paragraph("body")],
        ),
      ]),
  },
  {
    name: "atom-and-callout-openers",
    makeDoc: () =>
      directRichdoc([
        paragraph([
          xmlElement("inlineAtom", {
            atomId: "chart",
            params: "",
            source: "atom:chart value=left}}right",
          }),
        ]),
        xmlElement(
          "callout",
          { calloutType: "note]spoof", fold: "", title: "title" },
          [paragraph("body")],
        ),
      ]),
  },
  {
    name: "code-language-backtick",
    makeDoc: () =>
      directRichdoc([
        xmlElement("codeBlock", { language: "lang`tick" }, [xmlText("code")]),
      ]),
  },
  {
    name: "multi-block-table-cell-separator",
    makeDoc: () =>
      directRichdoc([
        table([
          tableRow([
            tableCell("tableHeader", "H"),
          ]),
          tableRow([
            xmlElement(
              "tableCell",
              { colspan: 1, rowspan: 1 },
              [paragraph("first"), paragraph("second")],
            ),
          ]),
        ]),
      ]),
  },
  {
    name: "code-language-leading-tilde",
    makeDoc: () => directRichdoc([
      xmlElement("codeBlock", { language: "~lang`tick" }, [xmlText("before\n~~~\n```\nafter")]),
      paragraph("After code"),
    ]),
  },
  {
    name: "empty-code-block-containers",
    makeDoc: () => directRichdoc([
      xmlElement("bulletList", {}, ["js", "lang`tick"].map(language =>
        xmlElement("listItem", {}, [paragraph("intro"), xmlElement("codeBlock", { language }, [])]),
      )),
      xmlElement("blockquote", {}, [xmlElement("codeBlock", { language: "lang`tick" }, [])]),
      paragraph("After code"),
    ]),
  },
  {
    // Raw HTML the document holds as text settles as inert text, across marks,
    // with literal references, links and atoms in it, and real ones beside it.
    // ydoc.rs raw_html_text_settles_as_inert_text_the_importer_reopens and the
    // importer's RAW_HTML_SETTLED test expect the same bytes.
    name: "raw-html-literal-text",
    makeDoc: () => directRichdoc([
      paragraph([
        xmlRuns([
          ["Lit <span title=\"q 'é' &#92;\">\\* {{atom:a}} https://in.example/a_b www.in.example a@b.co <https://auto.example> &#123;"],
          ["x", { bold: {} }],
          ["*  \nnext</span> and "],
          ["out", { link: linkAttrs("https://out.example") }],
          [" end "],
        ]),
        xmlElement("inlineAtom", { atomId: "rate", params: "150", source: "atom:rate 150" }),
        xmlText(" ü."),
      ]),
      paragraph([xmlRuns([["<b>a=b \\*c</b>", { highlight: {} }]])]),
      paragraph([xmlRuns([["code "], ["<b>*x*</b>", { code: {} }]])]),
      paragraph([
        xmlText("<!-- $x$ ==y== --> "),
        xmlElement("mathInline", { tex: "z" }),
        xmlText("."),
      ]),
      paragraph("<b>x</b> &#123; &#92; <i>y</i>"),
      paragraph([
        xmlRuns([
          ["<!-- a: b,\n\n \t\n{{atom:a}} \\* https://in.example *y* --> "],
          ["real", { bold: {} }],
          ["."],
        ]),
      ]),
      paragraph([
        xmlRuns([
          ["<pre>one\n   ", { bold: {} }],
          ["\ntwo</pre> and "],
          ["real", { bold: {} }],
          ["."],
        ]),
      ]),
    ]),
  },
  {
    // #4093: a paragraph that starts with a hard break, at the top level and
    // in list and task items.
    name: "leading-hard-break",
    makeDoc: () =>
      directRichdoc([
        paragraph([xmlElement("hardBreak"), xmlText("after a leading break")]),
        paragraph([xmlElement("hardBreak"), xmlText(" spaced after a leading break")]),
        xmlElement("bulletList", {}, [
          xmlElement("listItem", {}, [
            paragraph("first"),
            paragraph([xmlElement("hardBreak"), xmlText(" in a list item")]),
          ]),
        ]),
        xmlElement("taskList", {}, [
          xmlElement("taskItem", { checked: false }, [
            paragraph("first"),
            paragraph([xmlElement("hardBreak"), xmlText(" in a task item")]),
          ]),
        ]),
        paragraph([
          xmlElement("hardBreak"),
          xmlElement("hardBreak"),
          xmlText("after two leading breaks"),
        ]),
        paragraph([
          xmlText("before"),
          xmlElement("hardBreak"),
          xmlElement("hardBreak"),
          xmlText("after a blank line"),
        ]),
        paragraph([xmlText("ends with a break"), xmlElement("hardBreak")]),
        // A backslash that ends a paragraph would read back as literal text.
        paragraph([xmlElement("hardBreak"), xmlElement("hardBreak")]),
        paragraph([
          xmlText("ends with breaks"),
          xmlElement("hardBreak"),
          xmlElement("hardBreak"),
          xmlElement("hardBreak"),
        ]),
        paragraph([xmlElement("hardBreak"), xmlText(" ")]),
        paragraph([
          xmlElement("hardBreak"),
          xmlText(" "),
          xmlElement("hardBreak"),
          xmlText("after a line of a space"),
        ]),
        paragraph([
          xmlText("a"),
          xmlElement("hardBreak"),
          xmlElement("hardBreak"),
          xmlText(" "),
          xmlElement("hardBreak"),
          xmlText("after a break and a line of a space"),
        ]),
        paragraph([xmlElement("hardBreak"), xmlText(" \nafter a line of a space in the text")]),
        // Other Unicode spaces are blank only on a paragraph's last line.
        paragraph([xmlElement("hardBreak"), xmlText("　")]),
        paragraph([
          xmlElement("hardBreak"),
          xmlText(" "),
          xmlElement("hardBreak"),
          xmlText("after a line of an em space"),
        ]),
        // A code span of a space is visible, so the break keeps its backslash.
        paragraph([xmlElement("hardBreak"), xmlText(" ", { code: {} })]),
        xmlElement("bulletList", {}, [
          xmlElement("listItem", {}, [
            paragraph([
              xmlText("item"),
              xmlElement("hardBreak"),
              xmlElement("hardBreak"),
              xmlElement("hardBreak"),
            ]),
          ]),
        ]),
        table([
          tableRow([tableCell("tableHeader", "head")]),
          tableRow([
            tableCell("tableCell", [xmlElement("hardBreak"), xmlText("in a cell")]),
          ]),
          tableRow([
            tableCell("tableCell", [xmlText("a"), xmlElement("hardBreak"), xmlText("b")]),
          ]),
          tableRow([tableCell("tableCell", [xmlText("ends"), xmlElement("hardBreak")])]),
          tableRow([
            tableCell("tableCell", [xmlElement("hardBreak"), xmlText(" spaced in a cell")]),
          ]),
          tableRow([
            tableCell("tableCell", [xmlText("a  "), xmlElement("hardBreak"), xmlText("  b")]),
          ]),
          tableRow([
            xmlElement("tableCell", { colspan: 1, rowspan: 1 }, [
              paragraph("first block "),
              paragraph(" second block"),
            ]),
          ]),
        ]),
      ]),
  },
  {
    // #4110: a non-breaking space in paragraph text is written as a
    // reference, as task-list parsing reads a literal one as indentation.
    name: "non-breaking-space",
    makeDoc: () =>
      directRichdoc([
        paragraph("a\u00a0b"),
        paragraph("\u00a0starts a paragraph"),
        paragraph([xmlText("bold\u00a0text", { bold: {} })]),
        paragraph([xmlText("code\u00a0span", { code: {} })]),
        paragraph([xmlElement("hardBreak"), xmlText("\u00a0")]),
        paragraph([xmlText("x"), xmlElement("hardBreak"), xmlElement("hardBreak"), xmlText("\u00a0")]),
        paragraph("line\n\u00a0- after a newline"),
        // An empty link keeps it as the file holds it, and text between two
        // empty links is written as other text is.
        paragraph('[](https://e.example "a\u00a0b")'),
        paragraph("x [](a\u00a0b) \u00a0y"),
        paragraph("[](a&b) \u00a0 [](c&d)"),
        paragraph("[](&)\u00a0[](&)"),
        // It opens no block, as other text does not.
        paragraph("-\u00a0dash"),
        paragraph("#\u00a0hash"),
        paragraph("1.\u00a0one"),
        paragraph("line\n-\u00a0dash after a newline"),
        paragraph("-\rcarriage return"),
        // Marks nest as they would around other text.
        paragraph([xmlText("a\u00a0b", { bold: {}, strike: {} }), xmlText("c", { strike: {} })]),
        paragraph([xmlText("a\u00a0", { bold: {} }), xmlText("b")]),
        xmlElement("heading", { level: 2 }, [xmlText("heading\u00a0text")]),
        xmlElement("bulletList", {}, [
          xmlElement("listItem", {}, [paragraph("\u00a0in a list item")]),
        ]),
        xmlElement("taskList", {}, [
          xmlElement("taskItem", { checked: false }, [paragraph("\u00a0in a task item")]),
        ]),
      ]),
  },
  {
    // #4110: a table pads its columns to the text a cell writes, references
    // and empty links included.
    name: "table-cell-references",
    makeDoc: () =>
      directRichdoc([
        table([
          tableRow([tableCell("tableHeader", "head")]),
          tableRow([tableCell("tableCell", "a\u00a0b")]),
          tableRow([tableCell("tableCell", "x\ry")]),
          tableRow([
            tableCell("tableCell", [xmlText("a"), xmlElement("hardBreak"), xmlText("\tb")]),
          ]),
          tableRow([tableCell("tableCell", "[](a&b)")]),
          tableRow([tableCell("tableCell", "[](a\u00a0b)")]),
          tableRow([tableCell("tableCell", "a&b <c>")]),
          tableRow([tableCell("tableCell", '[](a "x <br> y")')]),
          tableRow([tableCell("tableCell", "[](a<br>b)")]),
          tableRow([tableCell("tableCell", "[](a&lt;br&gt;b)")]),
          tableRow([tableCell("tableCell", "a&lt;br&gt;b")]),
          tableRow([tableCell("tableCell", [xmlText("&lt;br&gt;", { code: {} })])]),
          tableRow([tableCell("tableCell", [xmlText("&amp;lt;br&amp;gt;", { code: {} })])]),
          tableRow([
            tableCell("tableCell", [
              xmlText("y", { link: linkAttrs("a`b") }),
              xmlText(" "),
              xmlText("&lt;br&gt;", { code: {} }),
            ]),
          ]),
          tableRow([
            tableCell("tableCell", [xmlText("[](a`b) "), xmlText("&lt;br&gt;", { code: {} })]),
          ]),
          // A cell writes its text's backticks and backslashes unescaped
          // (#4883), so these pin a known gap, not the wanted output.
          tableRow([
            tableCell("tableCell", [xmlText("a ` <br> b "), xmlText("x", { code: {} })]),
          ]),
          tableRow([
            tableCell("tableCell", [
              xmlText("\\"),
              xmlText("a", { code: {} }),
              xmlText("<br>"),
              xmlText("b", { code: {} }),
            ]),
          ]),
          tableRow([
            xmlElement("tableCell", { colspan: 1, rowspan: 1 }, [
              paragraph("`"),
              paragraph([xmlText("<br>"), xmlText("x", { code: {} })]),
            ]),
          ]),
          tableRow([
            xmlElement("tableCell", { colspan: 1, rowspan: 1 }, [
              table([tableRow([tableCell("tableHeader", "a|b")])]),
            ]),
          ]),
        ]),
      ]),
  },
  {
    // #4110: an empty link the parser keeps as written, a link written as
    // references, a raw HTML reference, and a block opener's reference are
    // written inside their text, so block openers and marks read the text
    // around them as one.
    name: "written-inside-text",
    makeDoc: () =>
      directRichdoc([
        paragraph("-[](a&b)"),
        paragraph("#[](a<b)"),
        paragraph("1.[](a>b)"),
        paragraph("-[](a\u00a0b)"),
        paragraph("#[](a\nb)"),
        paragraph("x\n-[](a&b)"),
        paragraph("-[](a\n# b)"),
        ...["&", "<", ">", "\u00a0", "\n"].map((character) =>
          paragraph([
            xmlText(`a[](x${character}y)`, { bold: {}, strike: {} }),
            xmlText("c", { strike: {} }),
          ]),
        ),
        paragraph([
          xmlText("a[](x\n# y)", { bold: {}, strike: {} }),
          xmlText("c", { strike: {} }),
        ]),
        paragraph([xmlText("<a-b>", { bold: {}, strike: {} }), xmlText("c", { strike: {} })]),
        paragraph([xmlText("x\n# y", { bold: {}, strike: {} }), xmlText("c", { strike: {} })]),
        paragraph("[](u \"\u007f\n# b\") [](a&b)"),
        paragraph("[](u \"&\")[](u \"\r\")[](u \"&\")"),
        paragraph([xmlText("[](u \"&\n=\") <a-b>", { highlight: {} })]),
      ]),
  },
  {
    // Sealed pieces are written as their source, and a loose list keeps a
    // blank line between its items and between an item's blocks.
    name: "sealed-pieces-and-loose-lists",
    makeDoc: () =>
      directRichdoc([
        xmlElement("rawBlock", { source: '<p align="center">\n  <img src="/logo.png">\n</p>' }),
        paragraph([
          xmlText("Press "),
          xmlElement("rawInline", { source: "<kbd>" }),
          xmlText("K"),
          xmlElement("rawInline", { source: "</kbd>" }),
          xmlElement("rawInline", { source: "&nbsp;" }),
          xmlText(" now"),
        ]),
        xmlElement("rawBlock", { source: '[docs]: https://example.com "Docs"' }),
        xmlElement("bulletList", { loose: true }, [
          xmlElement("listItem", {}, [paragraph("one")]),
          xmlElement("listItem", {}, [
            paragraph("two"),
            xmlElement("rawBlock", { source: "<!-- note -->" }),
          ]),
        ]),
        xmlElement("orderedList", { start: 3, loose: true }, [
          xmlElement("listItem", {}, [paragraph("three")]),
          xmlElement("listItem", {}, [paragraph("four"), paragraph("more")]),
        ]),
        xmlElement("taskList", { loose: true }, [
          xmlElement("taskItem", { checked: true }, [paragraph("done")]),
          xmlElement("taskItem", { checked: false }, [paragraph("open")]),
        ]),
        xmlElement("bulletList", {}, [
          xmlElement("listItem", {}, [paragraph("tight")]),
          xmlElement("listItem", {}, [paragraph("list")]),
        ]),
        // A piece ending a line starts the next one, so the text after it is
        // escaped as at any line start.
        paragraph([
          xmlText("a"),
          xmlElement("rawInline", { source: "<br>\n" }),
          xmlText("# b"),
        ]),
        // A piece is written exactly, even its leading space or blank lines.
        paragraph([xmlElement("rawInline", { source: " <kbd>" }), xmlText("x")]),
        xmlElement("bulletList", {}, [
          xmlElement("listItem", {}, [
            paragraph([]),
            xmlElement("rawBlock", { source: "\n\n<div>" }),
          ]),
        ]),
        // The parts of a loose list that mixes plain and task items keep the
        // blank line between them inside an item too.
        xmlElement("bulletList", {}, [
          xmlElement("listItem", {}, [
            paragraph("trip"),
            xmlElement("bulletList", { loose: true }, [
              xmlElement("listItem", {}, [paragraph("buy milk")]),
            ]),
            xmlElement("taskList", { loose: true }, [
              xmlElement("taskItem", { checked: false }, [paragraph("call mum")]),
            ]),
          ]),
        ]),
        // In an item of a loose list, a tight list that mixes plain and task
        // items stays one tight list.
        xmlElement("bulletList", { loose: true }, [
          xmlElement("listItem", {}, [
            paragraph("a"),
            xmlElement("bulletList", {}, [xmlElement("listItem", {}, [paragraph("b")])]),
            xmlElement("taskList", {}, [
              xmlElement("taskItem", { checked: false }, [paragraph("c")]),
            ]),
            paragraph("d"),
          ]),
        ]),
        // In a cell, a piece is written in the cell's form, which has no
        // unescaped pipe and no line break.
        table([
          tableRow([tableCell("tableHeader", "Value")]),
          tableRow([
            xmlElement("tableCell", { colspan: 1, rowspan: 1 }, [
              paragraph([
                xmlText("x "),
                xmlElement("rawInline", { source: "<kbd>a|b</kbd>" }),
                xmlElement("rawInline", { source: "c\\|d" }),
              ]),
              xmlElement("rawBlock", { source: "<div>\na|b\n</div>" }),
            ]),
          ]),
        ]),
      ]),
  },
  {
    // A note holding only a sealed entity is not an empty note.
    name: "sealed-entity-alone",
    makeDoc: () => directRichdoc([paragraph([xmlElement("rawInline", { source: "&nbsp;" })])]),
  },
  {
    // #4107: two edits merged at once can leave a list with no items or an
    // item with nothing in it. The editor leaves them out, so the file does.
    name: "empty-list-items",
    makeDoc: () =>
      directRichdoc([
        xmlElement("orderedList", { start: 1 }, [
          xmlElement("listItem"),
          xmlElement("listItem", {}, [paragraph("a")]),
          xmlElement("listItem"),
          xmlElement("listItem", {}, [paragraph("b")]),
        ]),
        xmlElement("taskList", {}, [
          xmlElement("taskItem", { checked: false }, [paragraph("c")]),
          xmlElement("taskItem", { checked: false }),
          xmlElement("taskItem", { checked: true }),
          xmlElement("taskItem", { checked: false }, [paragraph("d")]),
        ]),
      ]),
  },
  {
    name: "empty-lists",
    makeDoc: () =>
      directRichdoc([
        paragraph("a"),
        xmlElement("bulletList"),
        paragraph("b"),
        xmlElement("bulletList", {}, [xmlElement("listItem"), xmlElement("listItem")]),
        xmlElement("bulletList", {}, [
          xmlElement("listItem", {}, [xmlElement("bulletList"), paragraph("c")]),
          xmlElement("listItem", {}, [paragraph("d"), xmlElement("orderedList", { start: 1 })]),
        ]),
        xmlElement("taskList", {}, [
          xmlElement("taskItem", { checked: true }, [xmlElement("bulletList")]),
          xmlElement("taskItem", { checked: false }, [paragraph("e")]),
        ]),
      ]),
  },
  {
    name: "empty-list-in-table-cell",
    makeDoc: () =>
      directRichdoc([
        table([
          tableRow([tableCell("tableHeader", "head")]),
          tableRow([
            xmlElement("tableCell", { colspan: 1, rowspan: 1 }, [
              paragraph("a"),
              xmlElement("bulletList"),
              paragraph("b"),
            ]),
          ]),
        ]),
      ]),
  },
  {
    // #4139: marks nest in an order whose delimiters the reader reads back.
    // In a paragraph with a mark other than code, a typed `*`, `_`, backtick,
    // or backslash the reader would read as syntax is escaped. The last
    // paragraph and the heading have no such mark, so they are written as
    // typed. Marks whose old order reads back keep it.
    name: "mixed-formatting",
    makeDoc: () =>
      directRichdoc([
        paragraph([xmlRuns([["un"], ["do", { bold: {}, underline: {} }], ["ne"]])]),
        paragraph([xmlRuns([["a"], ["b", { italic: {}, underline: {} }]])]),
        paragraph([
          xmlRuns([["a", { italic: {} }], ["b", { italic: {}, bold: {} }], [" ", { bold: {} }], ["c"]]),
        ]),
        paragraph([
          xmlRuns([
            ["a", { italic: {} }],
            ["b", { italic: {}, highlight: {} }],
            [" ", { highlight: {} }],
            ["c"],
          ]),
        ]),
        paragraph([xmlRuns([["a"], ["x", { bold: {}, strike: {} }], ["b"]])]),
        paragraph([xmlRuns([["b", { bold: {} }], [" *a b* _a b_ a*b* 2 * 3 snake_case_name a ** b"]])]),
        paragraph([xmlRuns([["b", { bold: {} }], [" a ` b "], ["x", { code: {} }]])]),
        paragraph([xmlRuns([["b", { bold: {} }], [" a \\"], ["x", { code: {} }]])]),
        paragraph([xmlRuns([["a\\"], ["b", { bold: {} }]])]),
        paragraph([xmlRuns([["b", { bold: {} }], [" a\\*b*"]])]),
        paragraph([xmlRuns([["b", { bold: {} }], [" 😀_b_😀"]])]),
        paragraph("*a b* _a b_ a*b* 2 * 3 snake_case_name a ** b"),
        xmlElement("heading", { level: 1 }, [xmlText("a \\!")]),
        paragraph([
          xmlRuns([
            ["a", { bold: {}, underline: {} }],
            ["b", { bold: {}, strike: {}, highlight: {} }],
            ["c", { strike: {} }],
          ]),
        ]),
        paragraph([
          xmlRuns([
            ["don`t", { italic: {}, underline: {} }],
            [" ", { underline: {} }],
            ["run "],
            ["ls", { code: {} }],
          ]),
        ]),
        paragraph([
          xmlRuns([["don`t", { italic: {}, underline: {} }], [" run "], ["ls", { code: {} }]]),
        ]),
        paragraph([xmlRuns([["`", { bold: {}, underline: {} }], ["x", { code: {} }]])]),
        paragraph([
          xmlRuns([["\\", { code: {} }], ["`a", { italic: {}, underline: {} }], ["x", { code: {} }]]),
        ]),
      ]),
  },
  {
    // Both writers spend the same pairing work: the first paragraph is the
    // longest of these whose typed characters are still escaped, and the
    // others are written as typed, a backslash before punctuation included.
    name: "pairing-budget",
    makeDoc: () =>
      directRichdoc(
        [
          [104, ""],
          [105, ""],
          [106, "\\!"],
        ].map(([repeats, end]) =>
          paragraph([xmlRuns([["b", { bold: {} }], [" " + "*_`\\x ".repeat(repeats) + end]])]),
        ),
      ),
  },
  {
    name: "multi-block-table-cell-containers",
    makeDoc: () => {
      const cell = (block) =>
        xmlElement("tableCell", { colspan: 1, rowspan: 1 }, [
          paragraph("first"),
          block,
          paragraph("last"),
        ]);
      return directRichdoc([
        table([
          tableRow(["Quote", "Callout", "Numbered", "Table"].map((name) =>
            tableCell("tableHeader", name),
          )),
          tableRow([
            cell(xmlElement("blockquote", {}, [paragraph("quoted")])),
            cell(xmlElement("callout", { calloutType: "note", fold: "", title: "" }, [
              paragraph("inside"),
            ])),
            cell(xmlElement("orderedList", { start: 1 }, [
              xmlElement("listItem", {}, [paragraph("item")]),
            ])),
            cell(table([tableRow([tableCell("tableHeader", "cell")])])),
          ]),
        ]),
      ]);
    },
  },
  {
    name: "multi-block-table-cell-context",
    makeDoc: () => {
      const cell = (...blocks) =>
        xmlElement("tableCell", { colspan: 1, rowspan: 1 }, [
          paragraph("first"),
          ...blocks,
          paragraph("last"),
        ]);
      return directRichdoc([
        table([
          tableRow(["Code", "Empty", "Numbered", "Task"].map((name) =>
            tableCell("tableHeader", name),
          )),
          tableRow([
            cell(xmlElement("blockquote", {}, [
              xmlElement("codeBlock", { language: "js" }, [xmlText("x")]),
            ])),
            cell(paragraph([]), paragraph([])),
            cell(xmlElement("orderedList", { start: 1 }, [
              xmlElement("listItem", {}, [paragraph(" one")]),
            ])),
            cell(xmlElement("taskList", {}, [
              xmlElement("taskItem", { checked: true }, [paragraph(" done")]),
            ])),
          ]),
          tableRow([
            cell(xmlElement("codeBlock", { language: "" }, [xmlText("a\n\n\nb")])),
            cell(xmlElement("codeBlock", { language: "" }, []), paragraph([])),
            cell(xmlElement("bulletList", {}, [
              xmlElement("listItem", {}, [
                paragraph("one"),
                xmlElement("codeBlock", { language: "" }, [xmlText("x")]),
              ]),
            ])),
            cell(xmlElement("callout", { calloutType: "note", fold: "", title: "" }, [
              xmlElement("codeBlock", { language: "lang`tick" }, [xmlText("y ``` z")]),
            ])),
          ]),
        ]),
      ]);
    },
  },
  {
    name: "typed-tildes-equals-and-pluses",
    makeDoc: () =>
      directRichdoc([
        paragraph([xmlRuns([["~50", { strike: {} }], [" and "], ["50~", { strike: {} }]])]),
        paragraph([xmlRuns([["a"], ["~", { strike: {} }], ["b "], ["a~b", { strike: {} }]])]),
        paragraph([
          xmlRuns([["x+", { underline: {} }], [" "], ["+x", { underline: {} }], [" "], ["a++b", { underline: {} }]]),
        ]),
        paragraph([xmlRuns([["x=", { highlight: {} }], [" "], ["a=b", { highlight: {} }], [" ==c"]])]),
        paragraph([xmlRuns([["b", { bold: {} }], [" ~~a~~ ~a~ ==a== ++a++"]])]),
        paragraph([xmlRuns([["a ~~b~~ c", { bold: {} }]])]),
        paragraph([xmlRuns([["b", { bold: {} }], [" c++ and c++"]])]),
        paragraph([xmlRuns([["c++ "], ["x", { underline: {} }]])]),
        paragraph([xmlRuns([["b", { bold: {} }], [" c++ is fine, ~/a and ~/b, a = b == c == d"]])]),
        paragraph([xmlRuns([["~/a "], ["x", { strike: {} }], [" +++++"]])]),
        paragraph([xmlRuns([["b", { bold: {} }], [" x"]]), xmlElement("hardBreak"), xmlText("~~~ y")]),
        paragraph([
          xmlRuns([
            ["a~"],
            ["b", { strike: {} }],
            [" a+"],
            ["b", { underline: {} }],
            [" a="],
            ["b", { highlight: {} }],
          ]),
        ]),
        paragraph([xmlRuns([["===x== "], ["B", { bold: {} }]])]),
        paragraph([
          xmlRuns([["B", { bold: {} }], [" ++a "], ["++", { code: {} }], [" ==a "], ["x==y", { code: {} }]]),
        ]),
        paragraph([xmlRuns([["B", { bold: {} }], [" ==x ==y== ~"], ["code", { code: {} }]])]),
        paragraph([xmlRuns([["B", { bold: {} }], ["c++", { code: {} }], [" c++"]])]),
        paragraph([xmlRuns([["a~"], ["!", { bold: {} }], [" b~"]])]),
      ]),
  },
  {
    name: "mixed-mark-pairing",
    makeDoc: () =>
      directRichdoc([
        paragraph([
          xmlRuns([
            ["a", { bold: {}, italic: {} }],
            ["b", { bold: {} }],
            ["c", { bold: {}, italic: {} }],
          ]),
        ]),
        paragraph([xmlRuns([["a", { bold: {}, underline: {} }], ["b"], ["c", { bold: {} }]])]),
        paragraph([
          xmlRuns([
            ["a", { bold: {}, underline: {} }],
            ["b", { bold: {}, italic: {} }],
            ["c", { bold: {} }],
          ]),
        ]),
        paragraph([xmlRuns([["a"], ["b", { bold: {}, strike: {} }], ["c", { strike: {} }]])]),
        paragraph([xmlRuns([["a++"], ["x", { bold: {}, underline: {} }]])]),
        paragraph([
          xmlRuns([
            ["x "],
            ["a ", { bold: {}, italic: {} }],
            ["b", { bold: {} }],
            [" c", { bold: {}, highlight: {} }],
          ]),
        ]),
      ]),
  },
  {
    name: "link-address-delimiters",
    makeDoc: () =>
      directRichdoc([
        paragraph([
          xmlRuns([
            ["a", { underline: {} }],
            ["b", { underline: {}, link: linkAttrs("x++y") }],
            ["c", { underline: {} }],
          ]),
        ]),
        paragraph([
          xmlRuns([
            ["a", { highlight: {} }],
            ["b", { highlight: {}, link: linkAttrs("https://e.example/?t=YQ==") }],
            ["c", { highlight: {} }],
          ]),
        ]),
        paragraph([
          xmlRuns([
            ["b", { highlight: {}, link: linkAttrs("==y") }],
            ["c", { highlight: {} }],
          ]),
        ]),
        paragraph([
          xmlRuns([
            ["a", { bold: {}, underline: {} }],
            ["b", { bold: {}, underline: {}, link: linkAttrs("x++y") }],
            ["c", { underline: {} }],
          ]),
        ]),
        paragraph([
          xmlRuns([
            ["a", { underline: {} }],
            ["b", { underline: {}, link: linkAttrs("x==y") }],
            ["c", { underline: {} }],
          ]),
        ]),
      ]),
  },
  {
    // #4897: a backslash at the end of a mark reads back inside the mark.
    name: "backslash-in-marks",
    makeDoc: () =>
      directRichdoc([
        ...[{ bold: {} }, { italic: {} }, { strike: {} }, { highlight: {} }, { underline: {} }].map(
          (marks) => paragraph([xmlRuns([["a\\", marks]])]),
        ),
        paragraph([xmlRuns([["a\\!", { bold: {} }]])]),
        paragraph([xmlRuns([["a\\", { link: linkAttrs("x") }]])]),
      ]),
  },
  {
    name: "punctuation-bounded-marks",
    makeDoc: () =>
      directRichdoc(
        [
          [["a!", { bold: {} }], ["b"]],
          [["a"], ["!", { bold: {} }]],
          [["a*"], ["!", { bold: {} }]],
          [["!", { bold: {} }], ["*a"]],
          [["a!", { italic: {} }], ["b"]],
          [["a!", { strike: {} }], ["b"]],
          [["a"], ["!b", { strike: {} }]],
          [["a!", { bold: {} }], [" x"]],
          [["x "], ["!", { bold: {} }]],
          [["a`"], ["!", { bold: {} }], ["`"]],
          [["a=="], ["!", { bold: {} }], ["=="]],
          [["a!", { bold: {} }], ["b"], ["!c", { bold: {} }]],
          [["!", { bold: {} }], ["~x"]],
          [["á"], ["!", { bold: {} }]],
          [["\u{1D518}"], ["!", { bold: {} }]],
          [["a\\", { bold: {} }], ["b"]],
          [["x*"], ["a", { bold: {} }], ["b"]],
          [["a"], ["*b", { bold: {} }]],
          [["b*", { bold: {} }], ["a"]],
          [["a!", { bold: {}, link: linkAttrs("x") }], ["b"]],
          [["a!", { bold: {} }], ["\rb"]],
          [["C:\\a"], ["!", { bold: {} }]],
          [["https://example.com"], ["!", { bold: {} }]],
          [["www.example.com"], ["!", { bold: {} }]],
          [["me@example.com"], ["!", { bold: {} }]],
          [["@alice"], ["!", { bold: {} }]],
          [["https://example.com/"], ["a", { bold: {} }], ["b"], ["!", { bold: {} }]],
          [["www.example.com/"], ["!", { bold: {} }], ["b"]],
          [["a!", { bold: {} }], ["bob@example.com"]],
          [["a!", { bold: {} }], ["b_c_"]],
          [["_c_b"], ["!", { bold: {} }]],
          [["a!", { bold: {} }], ["b~~!c~~"]],
          [["a!", { bold: {} }], ["b==!c=="]],
          [["Value:", { bold: {} }], ["x+y"]],
          [["a!", { bold: {} }], ["b"], ["https://example.com", { code: {} }]],
          [["a!", { bold: {} }], ["www.example.com"]],
          [["\u{1F642}@" + "a".repeat(2045) + ".x"], ["!", { bold: {} }]],
          [["me@example.com"], ["!", { bold: {} }], ["@foo"]],
          [["\u{1F642}@a.x"], ["!", { bold: {} }]],
        ].map((runs) => paragraph([xmlRuns(runs)])),
      ),
  },
];

function makeRichdocProjection(index, fixture) {
  const doc = fixture.makeDoc ? fixture.makeDoc() : formatOneNote(fixture.markdown);
  const base = b64(Y.encodeStateAsUpdate(doc));
  const followup = capture(doc, () => {
    doc.getMap("meta").set("projectionFixture", fixture.name);
  });
  const updates = [base, followup];
  return {
    seed: -100 - index,
    contentKind: "richdoc",
    kind: `richdocProjection-${fixture.name}`,
    updates,
    mergedUpdateB64: b64(
      Y.mergeUpdates(updates.map((update) => Buffer.from(update, "base64"))),
    ),
    stateVectorB64: b64(Y.encodeStateVector(doc)),
    coverage: richdocCoverage(doc),
    expected: { markdown: yDocToMarkdown(doc) },
  };
}

function richdocCoverage(doc) {
  const nodes = new Set(["doc"]);
  const marks = new Set();
  const visit = (node) => {
    if (typeof node.toDelta === "function") {
      nodes.add("text");
      for (const op of node.toDelta()) {
        for (const mark of Object.keys(op.attributes ?? {})) marks.add(mark);
      }
      return;
    }
    if (typeof node.nodeName === "string") nodes.add(node.nodeName);
    for (const child of node.toArray()) visit(child);
  };
  visit(doc.getXmlFragment("body"));
  return {
    nodes: [...nodes].sort(),
    marks: [...marks].sort(),
  };
}

// The OffsetKind::Utf16 probe: a leading emoji makes byte and UTF-16 offsets of
// a later boundary differ without any mid-char panic. yjs measures in UTF-16, so
// inserting at index 4 in "😀XYZ" lands before "Z". A Utf16 yrs doc must agree; a
// Bytes yrs doc (index 4 = byte 4 = before "X") diverges.
function makeOffsetProbe() {
  const doc = new Y.Doc();
  const text = doc.getText("plainText");
  const base = capture(doc, () => text.insert(0, "😀XYZ"));
  const insertUpdate = capture(doc, () => text.insert(4, "!"));
  return {
    seed: -1,
    contentKind: "plaintext",
    kind: "offsetProbe",
    baseUpdateB64: base,
    updates: [base, insertUpdate],
    // The Rust test applies `baseUpdateB64` to a Utf16 doc and a Bytes doc, then
    // does a LOCAL insert of "!" at UTF-16 index 4 on each; Utf16 must equal
    // this yjs expectation, Bytes must not.
    expected: { textAfterInsertAt4: text.toString(), insertChar: "!", insertIndex: 4 },
  };
}

// Surrogate-split probe (binding constraint 3): inserting "X" at UTF-16 index 1
// splits the emoji's surrogate pair. yjs keeps the lone surrogates (its string
// stays ill-formed UTF-16); Rust strings cannot hold a lone surrogate, so yrs
// diverges. The R11b live adapter must validate isWellFormed() and reject/
// sanitize such an edit before journaling — this fixture pins that the boundary
// check is load-bearing (Rust must diverge from yjs here).
function makeSurrogateProbe() {
  const doc = new Y.Doc();
  const text = doc.getText("plainText");
  const base = capture(doc, () => text.insert(0, "😀")); // one astral char (2 UTF-16 units)
  const split = capture(doc, () => text.insert(1, "X")); // splits the surrogate pair
  const yjsStr = text.toString();
  return {
    seed: -3,
    contentKind: "plaintext",
    kind: "surrogateProbe",
    updates: [base, split],
    // yjs keeps a lone surrogate here; the Rust replay cannot match it.
    expected: { yjsText: yjsText(yjsStr), wellFormed: isWellFormedUtf16(yjsStr) },
  };
}

// Encode the possibly-ill-formed yjs string as an array of UTF-16 code units so
// the JSON fixture round-trips faithfully (JSON cannot carry a lone surrogate).
function yjsText(str) {
  const units = [];
  for (let i = 0; i < str.length; i++) units.push(str.charCodeAt(i));
  return units;
}
function isWellFormedUtf16(str) {
  return typeof str.isWellFormed === "function"
    ? str.isWellFormed()
    : !/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(str);
}

// Nested-frontmatter probe (binding constraint 2): yjs preserves object key
// insertion order; yrs stores Any::Map as a HashMap and re-encodes in random
// order. The Rust projection/canonical must sort nested keys, so the fixture's
// expectation is the sorted nested object.
function makeNestedFrontmatter() {
  const doc = new Y.Doc();
  const fm = doc.getMap("frontmatter");
  const updates = [];
  updates.push(capture(doc, () => fm.set("zeta", "z")));
  updates.push(
    capture(doc, () => fm.set("meta", { gamma: "g", alpha: "a", beta: "b", delta: "d" })),
  );
  const frontmatter = {};
  for (const [k, v] of fm.entries()) frontmatter[k] = v;
  return {
    seed: -2,
    contentKind: "richdoc",
    kind: "nestedFrontmatter",
    updates,
    mergedUpdateB64: b64(Y.mergeUpdates(updates.map((u) => Buffer.from(u, "base64")))),
    expected: { frontmatter },
  };
}

// The importer and the projector each keep their own reader for two of
// marked's rules: the inline `link` rule for a link with no text, and the
// block `def` rule. marked itself reads these seeded texts, so neither
// reader is its own oracle. A link range is UTF-16 offsets for the importer
// and UTF-8 byte offsets for the projector, from the same text, and a
// definition is the length of marked's `raw` in each. marked counts UTF-16
// units, so a range can end between the two halves of one character. Such a
// text keeps its UTF-16 ranges, has no UTF-8 ranges, and says why.
function makeMarkedOracle() {
  const probe = new marked.Tokenizer();
  probe.lexer = new marked.Lexer({ ...marked.getDefaults(), tokenizer: probe });
  const random = rng(0x5eed91);
  const pick = (pool) => pool[Math.floor(random() * pool.length)];
  const phrase = (pool, max) =>
    Array.from({ length: 1 + Math.floor(random() * max) }, () => pick(pool)).join("");
  const bytes = (value, at) => Buffer.byteLength(value.slice(0, at));
  const LINK = [
    "[](", "[](", "[](", "[](<", "[](u \"", "[", "]", "(", ")", "))", "<", ">",
    "<a>", "\"", "'", "\\", " ", "\t", "\n", "a", "u", "é", "日本", "😀",
    "\u00a0", "\u2028", "&#59;", "\\\"", "\\)", " \"t\"", " (t)", " 't'",
  ];
  const DEFINITION = [
    "u", "https://e.example", "<a b>", "<", ">", " ", "  ", "\t", "\n", "\"t\"",
    "'t'", "(t)", "\"", "'", "(", ")", "\\", "\\\"", "]", "[", ":", "é", "😀",
    "\u00a0", "#", "-", "x",
  ];
  const links = [
    "[]((a)", "[](a(b)c \"title\")", "[](a\\(b\\)c \"x\\\"y\")",
    "[](<a(b)> \"title\")", "[](u \"title with ) and <K, V>\")",
    "[](u (title with ( characters))", "<span>before [](u \"<K, V>\") after</span>",
    "[]( (a)b)", `[](u "${"[](".repeat(20)}`, `${"[](".repeat(20)}))`,
    `${"[](".repeat(20)})`, "[](u\u00a0\"t\")", "[](u \n \"t\")", "[](u\n\n\"t\")",
    "[](\t\nu\t)", "a [](x) b [](y \"z\") c [](<w>)", "[](u \"a\\\")\\\")",
    "[](u \"a\n2. b\")", "[](😀) [](é \"日本\")",
    ...Array.from({ length: 800 }, (_, index) => phrase(LINK, index % 8 === 0 ? 160 : 20)),
  ];
  const definitions = [
    "[a]: <https://e.example/?q=&#59;>", "[x]: https://h.example \"kept\"",
    "[x]:\nhttps://e.example\n\"t\"", "[x]: u\nmore", "[label]: not a definition",
    "[^1]: Footnote body.", "[x]: u 'a\nb'", "[x]: u (t)", "   [x]: u", "    [x]: u",
    "[ ]: u", "[x\\]]: u", "[x]: <a b> \"t\"", "[é 日本]: <😀> \"😀\"",
    ...Array.from({ length: 400 }, () =>
      `${pick(["", " ", "   ", "    "])}[${phrase(["x", "é", " ", "\\]", "😀", "\n"], 4)}]${pick([":", ": ", ":\n", " :", ""])}${phrase(DEFINITION, 10)}`),
  ];
  const whole = (value, offsets) => offsets.every((at) => value.slice(0, at).isWellFormed());
  const emptyLinks = links.map((text) => {
    const utf16 = [];
    for (let at = text.indexOf("[]("); at >= 0; at = text.indexOf("[](", at)) {
      const raw = probe.link(text.slice(at))?.raw;
      if (raw === undefined) {
        at += 1;
      } else {
        utf16.push([at, at + raw.length]);
        at += raw.length;
      }
    }
    if (!whole(text, utf16.flat())) {
      return {
        text,
        utf16,
        utf8: null,
        utf8Excluded:
          "marked ends a range between the two halves of a surrogate pair, where UTF-8 has no byte boundary",
      };
    }
    return { text, utf16, utf8: utf16.map(([from, to]) => [bytes(text, from), bytes(text, to)]) };
  });
  return {
    seed: -4,
    contentKind: "richdoc",
    kind: "markedOracle",
    updates: [],
    expected: {
      marked: JSON.parse(readFileSync(join(dirname(markedPath), "../package.json"), "utf8")).version,
      emptyLinks,
      definitions: definitions.map((text) => {
        const raw = probe.def(text)?.raw;
        return raw === undefined
          ? { text, utf16: null, utf8: null }
          : { text, utf16: raw.length, utf8: Buffer.byteLength(raw) };
      }),
    },
  };
}

// How the editor reads Markdown: each block's elements with their non-default
// attributes, and its text as runs of one set of marks.
const READING_DEFAULTS = { colspan: 1, rowspan: 1, loose: false, checked: false };
function editorReading(node) {
  if (typeof node.toDelta === "function") {
    const runs = [];
    for (const { insert, attributes } of node.toDelta()) {
      const marks = attributes ?? {};
      const last = runs.at(-1);
      if (last && JSON.stringify(last.m ?? {}) === JSON.stringify(marks)) last.x += insert;
      else runs.push(Object.keys(marks).length ? { x: insert, m: marks } : { x: insert });
    }
    return runs;
  }
  const children = node.toArray().flatMap(editorReading);
  const merged = [];
  for (const child of children) {
    const last = merged.at(-1);
    if (last && "x" in last && "x" in child && JSON.stringify(last.m ?? {}) === JSON.stringify(child.m ?? {})) last.x += child.x;
    else merged.push(child);
  }
  if (typeof node.getAttributes !== "function") return merged;
  const attrs = Object.fromEntries(
    Object.entries(node.getAttributes()).filter(([key, value]) => value != null && READING_DEFAULTS[key] !== value),
  );
  return [{ t: node.nodeName, ...(Object.keys(attrs).length ? { a: attrs } : {}), ...(merged.length ? { c: merged } : {}) }];
}
const readAsEditor = (markdown) =>
  getDohcYDocBodyFragment(formatOneNote(markdown)).toArray().flatMap(editorReading);

// A shared corpus of paragraphs and headings. The engine reads the same corpus
// and must read each block the editor's way wherever it reads marks at all.
function makeReaderParity() {
  const random = rng(0x1d1e);
  const pick = (pool) => pool[Math.floor(random() * pool.length)];
  const phrase = (pool, max) =>
    Array.from({ length: 1 + Math.floor(random() * max) }, () => pick(pool)).join("");
  const INLINE = [
    "*", "*", "**", "_", "__", "~", "~~", "`", "``", "a", "b", "word", " ", " ",
    "\n", ".", ",", "!", "?", "(", ")", "-", "#", "'", "\"", "é", "日本", "😀",
    "[a](https://e.example)", "[b](u \"t\")", "[**c**](x.md)", "![alt](x.png)",
    "![p](https://e.example/p.png \"t\")", "[", "]", "](", "![", "`code`",
    "*em*", "**strong**", "~~del~~", "_u_", "__s__", "1.", "*a*b", "x_y_z",
    "[`c`](u)", "[a `b` c](https://e.example)", "&amp;", "&lt;", "&gt;",
  ];
  const curated = [
    "plain text", "*em* and **strong** and ***both***", "_em_ and __strong__",
    "~~gone~~ and ~one~", "`code` and ``two `ticks` ``", "` padded `",
    "[label](https://e.example/a)", "[label](rel/path.md \"Title\")",
    "[**bold** label](https://e.example)", "![alt text](https://e.example/i.png)",
    "![alt](i.png \"t\")", "text ![a](i.png) between ![b](j.png) images",
    "**[link](https://e.example)** inside", "*a **b** c*", "**a *b* c**",
    "a*b*c", "a_b_c", "snake_case_name", "*unclosed", "**unclosed *em*",
    "`unclosed code", "[not a link]", "[a] (b)", "*a*b*", "**a**b**",
    "line one\nline *two*", "# heading **bold**", "## `code` heading",
    "### [link](https://e.example) heading", "***", "* * *", "*a\n*b",
    "~~a~~~", "~~~a~~", "**`code`**", "[`code`](https://e.example)",
    "Run `make` and see [`npm install`](https://docs.example/install).",
    "Some **bold** and a [link](https://a.example).", "[a`]`](u)", "[``a`](u)",
    "[`a](u)", "[``](u) `x](v)", "*see [`x`](u)*", "~~`gone`~~",
    "Use `a<b> & {c}` and *em*", "`&amp;` and **strong**",
    "`{{atom:x}}` and `$x$` and `a==b++c[[d` *em*", "[`a<b`](https://e.example) *em*",
    "*a* `x>` and `<y` *b*", "`<a` *x* `b>`", "``<a`b`` *x* ``c`>``",
    "``a`<`` _x_ ``>`b``", "`a&b` *em* <b>tag</b>", "[a](https://e.example/?a=1&b=2) *em*",
    "*em* &amp; &lt;b&gt; and **s**", "- &amp; *x*\n  - child", "[a &amp; b](https://e.example) *em*",
    "&amp;lt; and &amp;amp; *x*", "`&amp;` &amp; *x*", "a &copy; *x*", "AT&T *x*",
    "*a&amp;*b and **&lt;**x", "# Title &amp; *x*", "&lt;b&gt;hidden&lt;/b&gt; *x*", "x &amp *y*",
    "&gt; not a quote *x*",
  ];
  const read = readAsEditor;
  const accepted = (markdown) => {
    try {
      read(markdown);
      return true;
    } catch (error) {
      if (!String(error?.message).includes("not representable by the live document contract")) throw error;
      return false;
    }
  };
  const texts = [
    ...curated,
    ...Array.from({ length: 1500 }, (_, index) =>
      `${index % 5 === 0 ? "# " : ""}${phrase(INLINE, index % 10 === 0 ? 40 : 12)}`).filter(accepted),
  ];
  return {
    seed: -5,
    contentKind: "richdoc",
    kind: "readerParity",
    updates: [],
    expected: {
      cases: texts.map((markdown) => ({ markdown, reading: read(markdown) })),
    },
  };
}

function makeBlockReaderParity() {
  const markdowns = [
    "a\rb",
    "a\r\rb",
    "a\r",
    "a\r\nb\rc",
    "# h\rtext",
    "- a\rb",
    "1. a\r2. b",
    "> a\r> b",
    "```\na\rb\n```",
    "```\ra\r```",
    "a\r&#32;b",
    "- a\r\tb",
    "> &#32;x",
    "> a\n> &#9;b",
    "> &#32;   x",
    "- &#32;x",
    "> - &#32;x",
    "`<b>`\n&#32;x",
    "`[a]:`\n&#32;x",
    "- `<b>`\n  &#32;x",
    "a `<i>`\n&#32;x",
    "&lt;b\n&#32;x&gt;",
    "`[a]:` b\n&#32;x",
    "> `<b>`\n> &#32;x",
    "a b",
    " a",
    "a ",
    "a　b",
    "　a",
    "- a b",
    "-  a",
    "- a　b",
  ];
  return {
    seed: -6,
    contentKind: "richdoc",
    kind: "blockReaderParity",
    updates: [],
    expected: { cases: markdowns.map((markdown) => ({ markdown, reading: readAsEditor(markdown) })) },
  };
}

// Clear old generated fixtures in the selected output directory only.
for (const f of readdirSync(outputDir)) {
  if (f.endsWith(".json")) unlinkSync(join(outputDir, f));
}

const manifest = [];
function emit(fx) {
  const name = fx.kind
    ? `${fx.kind}.json`
    : `${fx.contentKind}-${String(fx.seed).padStart(3, "0")}.json`;
  writeFileSync(join(outputDir, name), JSON.stringify(fx, null, 1));
  manifest.push(name);
}

const SEEDS = 24;
for (let s = 1; s <= SEEDS; s++) emit(makePlaintext(s));
for (let s = 1; s <= SEEDS; s++) emit(makeRichdoc(1000 + s));
const projectionFixtures = RICHDOC_PROJECTION_CASES.map((fixture, index) => {
  try {
    return makeRichdocProjection(index, fixture);
  } catch (error) {
    throw new Error(
      `failed to generate richdocProjection-${fixture.name}.json`,
      { cause: error },
    );
  }
});
const coveredNodes = new Set(
  projectionFixtures.flatMap((fixture) => fixture.coverage.nodes),
);
const coveredMarks = new Set(
  projectionFixtures.flatMap((fixture) => fixture.coverage.marks),
);
// Format 1 holds every node and mark but literal punctuation.
const schema = formatOneSchema();
const missingNodes = Object.keys(schema.nodes).filter(
  (node) => !coveredNodes.has(node),
);
const missingMarks = Object.keys(schema.marks).filter(
  (mark) => !coveredMarks.has(mark),
);
if (missingNodes.length > 0 || missingMarks.length > 0) {
  throw new Error(
    `richdoc projection fixtures do not cover the TS schema:\nmissing nodes: ${missingNodes.join(", ") || "(none)"}\nmissing marks: ${missingMarks.join(", ") || "(none)"}`,
  );
}
projectionFixtures.forEach(emit);
emit(makeOffsetProbe());
emit(makeSurrogateProbe());
emit(makeNestedFrontmatter());
emit(makeMarkedOracle());
emit(makeReaderParity());
emit(makeBlockReaderParity());

writeFileSync(
  join(outputDir, "_manifest.json"),
  JSON.stringify({ fixtures: manifest }, null, 1),
);
console.log(
  `generated ${manifest.length} fixtures (${SEEDS} plaintext + ${SEEDS} random richdoc + ${projectionFixtures.length} richdoc projection + 3 probes + marked oracle + reader parity)`,
);
