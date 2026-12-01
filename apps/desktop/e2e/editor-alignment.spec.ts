import { expect, test } from "@playwright/test";
import { launchDesktopApp } from "./helpers/desktopApp";
import {
  cleanupDesktopWorkspace,
  createTempWorkspace,
  explorerRow,
  openWorkspaceFromFirstRun,
  waitForWorkspaceFile,
  writeWorkspaceFiles,
} from "./helpers/workspace";

// Left-alignment audit for the WYSIWYG editor: the TEXT of every top-level
// block type must share one left content edge — a straight vertical line down
// the gutter touches all of it. Decorations (list markers, the quote bar)
// hang left of that edge, and framed blocks (code, callouts) extend
// --dohc-editor-block-inset past the column so their inner padding lands
// their text back on the edge. A task list's checkboxes and a table's frame
// start on the edge instead. This spec measures the first text glyph of each
// block against a plain paragraph's.

const ALIGNMENT_DOC = `# Heading one

A plain paragraph that defines the shared content edge.

## Heading two

### Heading three

- Bullet item text
  - Nested bullet text

1. Ordered item text

A paragraph before a list that starts at ten.

10. Two-digit item text

A paragraph before a list that starts at a hundred.

100. Three-digit item text

- [ ] Task item text
- [x] Done task text

> A quoted line whose accent bar hangs in the gutter.

> [!tip] Callout title
> Callout body text on the edge.

\`\`\`ts
const code = "on the edge";
\`\`\`

| Alpha | Beta |
| --- | --- |
| Cell text | More |

---

Closing paragraph after the rule.
`;

interface BlockEdges {
  paneWidth: number;
  edges: Record<string, number | null>;
  boxes: Record<string, { left: number; right: number } | null>;
}

async function measure(page: import("@playwright/test").Page): Promise<BlockEdges> {
  return page.evaluate(() => {
    const editor = document.querySelector(".dohc-notion-editor");
    if (!editor) throw new Error("editor not mounted");

    const firstTextLeft = (el: Element | null): number | null => {
      if (!el) return null;
      const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT, {
        acceptNode: (node) =>
          node.textContent && node.textContent.trim().length > 0
            ? NodeFilter.FILTER_ACCEPT
            : NodeFilter.FILTER_SKIP,
      });
      const node = walker.nextNode();
      if (!node) return null;
      const range = document.createRange();
      range.selectNodeContents(node);
      const rect = range.getClientRects()[0];
      return rect ? rect.left : null;
    };

    const q = (selector: string): Element | null => editor.querySelector(selector);
    const box = (el: Element | null) => {
      if (!el) return null;
      const rect = el.getBoundingClientRect();
      return { left: rect.left, right: rect.right };
    };

    const taskItems = editor.querySelectorAll(
      ':scope > ul[data-type="taskList"] > li, :scope > ul > li[data-checked]',
    );

    return {
      paneWidth: editor.getBoundingClientRect().width,
      edges: {
        paragraph: firstTextLeft(q(":scope > p")),
        h1: firstTextLeft(q(":scope > h1")),
        h2: firstTextLeft(q(":scope > h2")),
        h3: firstTextLeft(q(":scope > h3")),
        bullet: firstTextLeft(q(":scope > ul:not([data-type='taskList']) > li")),
        nestedBullet: firstTextLeft(q(":scope > ul li ul > li")),
        ordered: firstTextLeft(q(":scope > ol > li")),
        task: firstTextLeft(taskItems[0]?.querySelector("div") ?? null),
        blockquote: firstTextLeft(q(":scope > blockquote")),
        callout: firstTextLeft(q(".dohc-callout-body > p")),
        code: firstTextLeft(q(":scope > pre code")),
        // Resizable tables render inside a .tableWrapper nodeview div.
        tableCell: firstTextLeft(q("table th:first-child")),
      },
      boxes: {
        hr: box(q(":scope > hr")),
        pre: box(q(":scope > pre")),
        toolbar: box(q(":scope > .dohc-code-block-toolbar")),
        table: box(q("table")),
        callout: box(q(".dohc-callout")),
        checkbox: box(taskItems[0]?.querySelector("input[type='checkbox']") ?? null),
      },
    };
  });
}

// The hover +/⋮ cluster before each block that reaches left of its text into
// the gutter. Outside list markers draw no box, so a bullet's left edge is
// measured: Inter at 15px puts its ink 17px left of the text. A number's
// marker is its digits, a period and a space, in the list's font. A table's
// mark is its leftmost row grip or ⋯ button, which stay laid out while hidden.
async function measureClusters(page: import("@playwright/test").Page) {
  return page.evaluate(() => {
    const editor = document.querySelector(".dohc-notion-editor");
    if (!editor) throw new Error("editor not mounted");
    // The marker's longhands, since its `font` shorthand reads back empty
    // (a marker sets its digits with tabular figures).
    const numberMark = (list: Element | null) => {
      const item = list?.querySelector(":scope > li");
      if (!list || !item) return null;
      const probe = document.createElement("span");
      probe.textContent = `${list.getAttribute("start") ?? "1"}. `;
      probe.style.cssText = "position:absolute;visibility:hidden;white-space:pre";
      const marker = getComputedStyle(item, "::marker");
      for (const name of [
        "fontFamily",
        "fontSize",
        "fontWeight",
        "fontStyle",
        "fontVariantNumeric",
      ] as const) {
        probe.style[name] = marker[name];
      }
      document.body.append(probe);
      const width = probe.getBoundingClientRect().width;
      probe.remove();
      return item.getBoundingClientRect().left - width;
    };
    const cluster = (block: Element | null) => {
      // A block has its cluster while the pointer is over it.
      block?.dispatchEvent(new MouseEvent("mousemove", { bubbles: true }));
      let node = block?.previousElementSibling ?? null;
      while (node && !node.classList.contains("dohc-block-affordance"))
        node = node.previousElementSibling;
      const rect = node?.getBoundingClientRect();
      return rect ? { left: rect.left, right: rect.right } : null;
    };
    const left = (el: Element | null | undefined) => el?.getBoundingClientRect().left ?? null;
    const tasks = editor.querySelector(":scope > ul:has(> li[data-checked])");
    const quote = editor.querySelector(":scope > blockquote");
    const pre = editor.querySelector(":scope > pre");
    const callout = editor.querySelector(":scope > .dohc-callout");
    const table = editor.querySelector(":scope > .tableWrapper");
    const ordered = editor.querySelector(":scope > ol:not([start])");
    const twoDigits = editor.querySelector(":scope > ol[start='10']");
    const threeDigits = editor.querySelector(":scope > ol[start='100']");
    const bulletCluster = cluster(
      editor.querySelector(":scope > ul:not(:has(> li[data-checked]))"),
    );
    const orderedCluster = cluster(ordered);
    const twoDigitsCluster = cluster(twoDigits);
    const threeDigitsCluster = cluster(threeDigits);
    const taskCluster = cluster(tasks);
    const quoteCluster = cluster(quote);
    const codeCluster = cluster(pre);
    const calloutCluster = cluster(callout);
    const tableCluster = cluster(table);
    const tableChrome = [
      ...(table?.querySelectorAll(".dohc-table-grip--row, .dohc-table-menu-btn") ?? []),
    ];
    return {
      editorLeft: editor.getBoundingClientRect().left,
      bullet: bulletCluster,
      ordered: orderedCluster,
      orderedLeft: numberMark(ordered),
      twoDigits: twoDigitsCluster,
      twoDigitsLeft: numberMark(twoDigits),
      threeDigits: threeDigitsCluster,
      threeDigitsLeft: numberMark(threeDigits),
      task: taskCluster,
      checkboxLeft: left(tasks?.querySelector("input[type='checkbox']")),
      quote: quoteCluster,
      barLeft: quote
        ? quote.getBoundingClientRect().left + parseFloat(getComputedStyle(quote, "::before").left)
        : null,
      code: codeCluster,
      codeLeft: left(pre),
      callout: calloutCluster,
      calloutLeft: left(callout),
      table: tableCluster,
      tableChromeLeft: tableChrome.length
        ? Math.min(...tableChrome.map((el) => el.getBoundingClientRect().left))
        : null,
    };
  });
}

// Every cluster ends 6px (with subpixel slack) left of its block's mark,
// inside the editor. The bullet's mark is Inter's at 15px.
function expectClustersClear(
  clusters: Awaited<ReturnType<typeof measureClusters>>,
  edge: number,
  { bullet = true } = {},
) {
  const marks = {
    ...(bullet ? { bullet: edge - 17 } : {}),
    ordered: clusters.orderedLeft,
    twoDigits: clusters.twoDigitsLeft,
    threeDigits: clusters.threeDigitsLeft,
    task: clusters.checkboxLeft,
    quote: clusters.barLeft,
    code: clusters.codeLeft,
    callout: clusters.calloutLeft,
    table: clusters.tableChromeLeft,
  };
  for (const [key, mark] of Object.entries(marks)) {
    const cluster = clusters[key as keyof typeof marks];
    expect(cluster, `${key} must have a cluster`).not.toBeNull();
    expect(mark, `${key} must have a mark`).not.toBeNull();
    expect.soft(cluster!.right, `${key} cluster clears its mark`).toBeLessThanOrEqual(mark! - 5.5);
    expect
      .soft(cluster!.left, `${key} cluster stays in the editor`)
      .toBeGreaterThanOrEqual(clusters.editorLeft);
  }
}

// Text-bearing blocks put their first glyph on the edge. Code and callout
// frames reach one block inset (16px) past it. A task list's checkboxes and a
// table's frame start on the edge. Task text follows one 15px checkbox and its
// 8px gap; a cell's text follows the table's 1px border and the cell's 10px
// padding.
function expectTextOnEdge({ edges, boxes }: BlockEdges, edge: number) {
  for (const key of [
    "h1",
    "h2",
    "h3",
    "bullet",
    "ordered",
    "blockquote",
    "callout",
    "code",
  ] as const) {
    expect(edges[key], `${key} must render text`).not.toBeNull();
    expect
      .soft(Math.abs(edges[key]! - edge), `${key} text must sit on the content edge`)
      .toBeLessThanOrEqual(1.5);
  }
  for (const key of ["pre", "callout"] as const) {
    expect(boxes[key], `${key} frame must render`).not.toBeNull();
    expect
      .soft(Math.abs(edge - 16 - boxes[key]!.left), `${key} frame overhangs the left gutter`)
      .toBeLessThanOrEqual(1.5);
  }
  expect(boxes.toolbar, "code toolbar must render").not.toBeNull();
  for (const side of ["left", "right"] as const) {
    expect
      .soft(
        Math.abs(boxes.toolbar![side] - boxes.pre![side]),
        `code toolbar's ${side} edge meets its frame's`,
      )
      .toBeLessThanOrEqual(1.5);
  }
  for (const [key, left] of [
    ["checkbox", boxes.checkbox?.left],
    ["table", boxes.table?.left],
  ] as const) {
    expect(left, `${key} must render`).toBeDefined();
    expect
      .soft(Math.abs(left! - edge), `${key} starts on the content edge`)
      .toBeLessThanOrEqual(1.5);
  }
  for (const [key, offset] of [
    ["task", 23],
    ["tableCell", 11],
  ] as const) {
    expect(edges[key], `${key} must render text`).not.toBeNull();
    expect
      .soft(Math.abs(edges[key]! - edge - offset), `${key} text sits ${offset}px in`)
      .toBeLessThanOrEqual(1.5);
  }
}

test("every block type's text sits on one shared left content edge", async () => {
  test.setTimeout(120_000);
  const temp = await createTempWorkspace();
  let desktop: Awaited<ReturnType<typeof launchDesktopApp>> | null = null;

  try {
    await writeWorkspaceFiles(temp, [{ path: "notes/alignment.md", contents: ALIGNMENT_DOC }]);

    desktop = await launchDesktopApp({ workspace: temp });
    const { app, page } = desktop;

    // Wide enough that the editor pane (window minus explorer + history rails)
    // centers the column with more than the side margin beside it.
    await app.evaluate(({ BrowserWindow }) => {
      BrowserWindow.getAllWindows()[0]?.setSize(1800, 950);
    });

    const workspace = await openWorkspaceFromFirstRun(page, temp);
    await waitForWorkspaceFile(page, workspace.workspaceId, "notes/alignment.md");
    await explorerRow(page, "notes").click();
    await explorerRow(page, "notes/alignment.md").click();
    await expect(page.getByTestId("markdown-editor")).toBeVisible({ timeout: 20_000 });
    await expect(page.locator(".dohc-callout")).toBeVisible({ timeout: 10_000 });

    const { paneWidth, edges, boxes } = await measure(page);
    expect(paneWidth).toBeGreaterThan(856); // measure(720) + 2 * side margin (68 at Inter 15px)

    const edge = edges.paragraph;
    expect(edge).not.toBeNull();

    expect(edges.nestedBullet).not.toBeNull();
    expect(Math.abs(edges.nestedBullet! - edge! - 24)).toBeLessThanOrEqual(1.5);

    expect(boxes.hr).not.toBeNull();
    expect(Math.abs(boxes.hr!.left - edge!)).toBeLessThanOrEqual(1.5);

    expectTextOnEdge({ paneWidth, edges, boxes }, edge!);
    expectClustersClear(await measureClusters(page), edge!);

    // A narrow pane has only the editor's side margin left of the text. The
    // same blocks line up there, and the table's wrapper still reaches 22px
    // into the margin, so the frame, not the row grips, stays on the edge.
    await app.evaluate(({ BrowserWindow }) => {
      BrowserWindow.getAllWindows()[0]?.setSize(1000, 950);
    });
    await expect.poll(async () => (await measure(page)).paneWidth).toBeLessThan(832);
    const narrow = await measure(page);
    const narrowEdge = narrow.edges.paragraph;
    expect(narrowEdge).not.toBeNull();
    expectTextOnEdge(narrow, narrowEdge!);
    expectClustersClear(await measureClusters(page), narrowEdge!);

    // The margin makes room for a three-digit number in every editor font
    // and size. theme.ts sets these from the settings file.
    for (const [font, size, suffix] of [
      ["var(--font-sans)", 24, null],
      ["var(--font-serif)", 24, null],
      ["var(--font-mono)", 15, "2"],
      ["var(--font-mono)", 24, "2"],
    ] as const) {
      await test.step(`${font} at ${size}px`, async () => {
        await page.evaluate(
          async ([font, size, suffix]) => {
            const style = document.documentElement.style;
            style.setProperty("--dohc-editor-font", font);
            style.setProperty("--dohc-editor-font-size", `${size}px`);
            if (suffix) style.setProperty("--dohc-editor-number-suffix", suffix);
            else style.removeProperty("--dohc-editor-number-suffix");
            await document.fonts.ready;
          },
          [font, size, suffix] as const,
        );
        const sized = await measure(page);
        expectTextOnEdge(sized, sized.edges.paragraph!);
        expectClustersClear(await measureClusters(page), sized.edges.paragraph!, { bullet: false });
      });
    }
    await page.evaluate(() => {
      for (const name of [
        "--dohc-editor-font",
        "--dohc-editor-font-size",
        "--dohc-editor-number-suffix",
      ]) {
        document.documentElement.style.removeProperty(name);
      }
    });

    // There the cluster stacks + above ⋮, and a one-item list's ⋮ runs below
    // its line, over the next block. The shown ⋮ takes the click there.
    await page.locator(".dohc-notion-editor > ol:not([start])").hover();
    const handleOnTop = await page.evaluate(() => {
      let node =
        document.querySelector(".dohc-notion-editor > ol:not([start])")?.previousElementSibling ??
        null;
      while (node && !node.classList.contains("dohc-block-affordance"))
        node = node.previousElementSibling;
      const handle = node?.querySelector(".dohc-block-handle");
      if (!handle) throw new Error("list has no handle");
      const rect = handle.getBoundingClientRect();
      return handle.contains(
        document.elementFromPoint(rect.left + rect.width / 2, rect.bottom - 0.5),
      );
    });
    expect(handleOnTop).toBe(true);
  } finally {
    await cleanupDesktopWorkspace(desktop, temp);
  }
});
