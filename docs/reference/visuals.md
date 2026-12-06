# Visuals in dohc

dohc previews standalone HTML files and inline visual blocks inside Markdown pages without giving them access to the workspace, local storage, or the network.

## Choose the right format

- **Standalone `.html` or `.htm` file:** Best for interactive charts, calculators, and full-page visual reports. Files outside detected app folders appear under **Visuals** in **Files > Home**. Link to them from a page with a standard Markdown link such as `[Quarterly chart](./chart.html)`.
- **Fenced ` ```html-preview ` block in a `.md` page:** Best for compact interactive visuals kept inside a page. Ordinary ` ```html ` fences remain plain syntax-highlighted code blocks.
- **Fenced ` ```svg ` block in a `.md` page:** Best for static vector diagrams and figures. dohc renders ` ```svg ` fences directly as `<img src="data:image/svg+xml;charset=utf-8,...">` images with no iframe and no script execution.
- **Folder app:** Use a workspace app (not a visual preview) when a view needs live Collection data, backend operations, or publishing.

## Execution and sandbox limits

Every `.html` preview and ` ```html-preview ` block runs inside an opaque-origin iframe (`sandbox="allow-scripts"`) with a strict Content Security Policy:

- **Offline only:** Network requests (`fetch`, `XMLHttpRequest`, WebSockets) and external `<script>`, `<link>`, `<img>`, and `@font-face` URLs are blocked. Inline all CSS, JavaScript, and SVG or `data:` assets in the HTML source.
- **No workspace access:** Visual frames have no access to the dohc bridge, sibling workspace files, cookies, or `localStorage`.
- **Click-to-run defaults:** Your own standalone `.html` files open in **Preview** automatically. Standalone `.html` files in a received share, and all ` ```html-preview ` blocks inside `.md` pages, wait for **Run preview** before running any script. An `.html` file inside an app folder opens in **Source** beside **Run app**.
- **Size limits:** Standalone `.html` files preview up to 2048 KiB. Inline ` ```html-preview ` and ` ```svg ` blocks preview up to 512 KiB.
- **Inline layout:** Inline ` ```html-preview ` blocks open at a fixed 400 px height with an **Expand** toggle so page scrolling stays stable. In the editor, select **Edit source** to expand the fence and edit its source.

## Authoring tips for agents

1. Keep every standalone `.html` visual and ` ```html-preview ` block completely self-contained. Do not load libraries or fonts from CDNs such as `unpkg.com`, `jsdelivr.net`, or Google Fonts.
2. Draw charts and diagrams with inline SVG, `<canvas>`, or inline JavaScript and CSS.
3. For static figures that need no interactivity, prefer a ` ```svg ` fence with an explicit `viewBox` attribute and `xmlns="http://www.w3.org/2000/svg"`. Malformed SVG falls back to plain code.
4. For large or reusable visuals, write a standalone `.html` file with `dohc_write_file` and link to it from a `.md` page instead of duplicating large markup inline.
