// Bundles editor/page.ts for the app's web view as static native assets: a small HTML file that pulls the script from
// its own file, so WebKit can keep its compiled form between web views, and the body's Inter files beside it. The app
// copies the files out of its assets once, then loads the HTML. Only a small manifest enters the JavaScript bundle.
import { build } from "esbuild";
import { createHash } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const outDir = resolve(root, "assets/editor");
const result = await build({
  entryPoints: [resolve(root, "editor/page.ts")],
  bundle: true,
  minify: true,
  format: "iife",
  platform: "browser",
  target: ["chrome109", "safari16.4"],
  write: false,
  logLevel: "warning",
});
const script = result.outputFiles[0].text;

// The page body's typeface: Inter, from the same package and variable wght files the desktop ships
// (@fontsource-variable/inter), with its faces and unicode ranges as written there. Only the Latin-script subsets ship;
// other scripts fall back to the system font. The files sit beside page.js.
const require = createRequire(import.meta.url);
const interCss = await readFile(require.resolve("@fontsource-variable/inter/index.css"), "utf8");
const fonts = [];
const faces = [];
for (const subset of ["latin", "latin-ext", "vietnamese"]) {
  const name = `inter-${subset}-wght-normal.woff2`;
  const face = interCss.match(
    new RegExp(`/\\* inter-${subset}-wght-normal \\*/\\s*(@font-face \\{[^}]*\\})`),
  )?.[1];
  if (!face) throw new Error(`@fontsource-variable/inter has no ${subset} face`);
  faces.push(face.replace(/url\([^)]*\)/, `url(${name})`));
  fonts.push({
    name,
    bytes: await readFile(require.resolve(`@fontsource-variable/inter/files/${name}`)),
  });
}

// As many as ARRIVAL_CUES in arrivalCue.ts.
const arrivals = Array.from({ length: 32 }, (_, name) => `arrived-${name}`);
const css = `
${faces.join("\n")}
:root { color-scheme: light dark; --ink: #1c1b18; --muted: #55524a; --subtle: #6c685d; --paper: #faf9f5; --panel: #f3f1ea; --selected: #dfdcd3; --pressed: rgba(28, 27, 24, 0.12); --accent: #2d342e; --rule: #e4e1d8; --arrived: rgba(28, 27, 24, 0.07); }
@media (prefers-color-scheme: dark) { :root { --ink: #f6f4ee; --muted: #aba79b; --subtle: #969184; --paper: #131211; --panel: #181715; --selected: #2f2d28; --pressed: rgba(246, 244, 238, 0.12); --accent: #d7d0c0; --rule: #2a2925; --arrived: rgba(246, 244, 238, 0.1); } }
html, body { margin: 0; height: 100%; overflow: hidden; background: var(--paper); color: var(--ink); -webkit-text-size-adjust: 100%; }
html { font-size: calc(17px * var(--text-scale, 1)); }
body { font: 1rem/1.6 "Inter Variable", -apple-system, system-ui, sans-serif; }
/* The page scrolls inside #editor, not the document, so the focus scroll in WebKit has nothing to move. */
#editor { height: 100%; box-sizing: border-box; overflow-y: auto; overscroll-behavior: contain; padding: 16px 16px 40vh; }
.page .icon { font-size: calc(44rem / 17); line-height: 1; margin: 8px 0 10px; }
.page .title { font-size: calc(30rem / 17); line-height: 1.2; font-weight: 700; margin: 0 0 12px; }
/* Each property is a pill, as on the desktop: its name, then its value. Read-only; a chevron only on a value that opens
   something, which keeps a 44 pt hit area around its 30 pt pill. */
.properties { display: flex; flex-wrap: wrap; gap: calc(6rem / 17); margin: 0 0 18px; padding: 0; }
.property { display: inline-flex; align-items: center; gap: calc(6rem / 17); box-sizing: border-box; min-height: calc(30rem / 17); max-width: 100%;
  padding: 3px calc(12rem / 17); border: 1px solid var(--rule); border-radius: calc(15rem / 17); font-size: calc(14rem / 17); line-height: 1.3; }
.property dt { flex-shrink: 0; color: var(--muted); overflow-wrap: break-word; }
.property dd { margin: 0; min-width: 0; color: var(--ink); overflow-wrap: anywhere; }
.property.opens { position: relative; }
/* From the padding box: 28 pt inside the borders plus 8 pt each way makes 44. */
.property.opens::before { content: ""; position: absolute; inset: -8px -4px; }
.property.opens dd::after { content: "\\203A" / ""; margin-left: calc(6rem / 17); color: var(--subtle); }
.markdown { outline: none; white-space: pre-wrap; word-wrap: break-word; }
.markdown h1 { font-size: calc(26rem / 17); } .markdown h2 { font-size: calc(20rem / 17); margin-top: 1.4em; } .markdown h3 { font-size: calc(18rem / 17); margin-top: 1.2em; }
/* Lists keep the desktop's rhythm at the phone's 17 pt, in em so it follows Dynamic Type: no paragraph gap inside an
   item, a 24 pt indent, 12 pt after the list. */
.markdown ul, .markdown ol { margin: 0 0 calc(12em / 17); padding-left: calc(24em / 17); }
.markdown li { line-height: 1.65; }
.markdown li > p { margin: 0; min-height: 1.65em; }
.markdown ul[data-type="taskList"] { padding-left: 0; list-style: none; }
.markdown li[data-type="taskItem"] { display: flex; align-items: flex-start; gap: 8px; list-style: none; }
.markdown li[data-type="taskItem"] > label { position: relative; display: inline-flex; flex: none; align-items: flex-start; padding-top: 0.28em; }
.markdown li[data-type="taskItem"] > label > input { width: 20px; height: 20px; margin: 0; accent-color: var(--accent); }
.markdown li[data-type="taskItem"] > label::before { content: ""; position: absolute; top: 0; left: -16px; right: -8px; height: 1.65em; }
.markdown li[data-type="taskItem"] > div { flex: 1; min-width: 0; }
.markdown li[data-type="taskItem"] > div > p { margin: 0; min-height: 1.65em; }
.markdown li[data-type="taskItem"][data-checked="true"] > div > p { color: var(--subtle); text-decoration: line-through; }
.markdown blockquote { margin: 0; padding-left: 12px; border-left: 3px solid var(--rule); }
.markdown code, .source { font: calc(15rem / 17) ui-monospace, monospace; }
.markdown :not(pre) > code { border-radius: 4px; padding: 1px 4px; background: var(--panel); }
.markdown pre { margin: 0 0 calc(12em / 17); padding: 10px 12px; border-radius: 8px; background: var(--panel); overflow-x: auto; }
.source { white-space: pre-wrap; word-wrap: break-word; margin: 0; }
.markdown .dohc-raw-block { white-space: pre-wrap; word-wrap: break-word; }
.markdown a { color: inherit; }
/* A wikilink reads as a link, as it opens like one. */
.markdown .dohc-wikilink-pill { text-decoration: underline; }
/* An image shows its alt text, quietly, until it loads, and for good if it can't; then it fits the page, as on the desktop. */
.markdown .dohc-image { color: var(--subtle); }
.markdown .dohc-image > img { display: block; max-width: 100%; height: auto; border-radius: 6px; }
/* A block that a change from elsewhere just rewrote (arrivalCue.ts): a neutral tint that fades, never a person's colour.
   One cue under ARRIVAL_CUES names, so a block that changes again plays it again. ARRIVAL_CUE_MS is its length. It is
   faint enough to keep a ticked to-do's words at 4.5:1. */
${arrivals.map((name) => `@keyframes ${name} { 0%, 45% { background-color: var(--arrived); } }\n.markdown .${name} { animation: ${name} 2.4s ease-out; }`).join("\n")}
.toolbar { position: fixed; left: 0; right: 0; bottom: var(--keyboard, 0px); z-index: 10; display: flex; flex-direction: column-reverse;
  border-top: 1px solid var(--rule); padding: 3px 6px; background: var(--panel); user-select: none; -webkit-user-select: none; }
.toolbar[hidden] { display: none; }
.toolbar-row, .toolbar-quick, .toolbar-history { display: flex; align-items: center; }
.toolbar-quick { flex: 1; justify-content: space-around; }
.toolbar-history { border-left: 1px solid var(--rule); }
.toolbar-more { font: 600 clamp(17px, 1rem, 21px) system-ui; letter-spacing: -0.04em; }
.toolbar-options:not([hidden]) { display: grid; grid-template-columns: repeat(var(--columns), minmax(var(--touch, 48px), 1fr));
  border-bottom: 1px solid var(--rule); padding-bottom: 3px; margin-bottom: 3px;
  max-height: calc(100vh - var(--keyboard, 0px) - var(--touch, 48px) - 72px); overflow-y: auto; }
.toolbar-button { position: relative; display: inline-flex; flex: none; align-items: center; justify-content: center;
  min-width: var(--touch, 48px);
  min-height: clamp(var(--touch, 48px), calc(36px * var(--text-scale, 1)), 56px);
  border: 0; border-radius: 8px; padding: 0; background: transparent; color: var(--muted);
  -webkit-tap-highlight-color: transparent; transition: background-color 80ms, color 80ms; }
.toolbar-button::before { content: ""; position:absolute; inset: 5px; border-radius: 10px; }
.toolbar-button[aria-pressed="true"] { color: var(--ink); }
.toolbar-button[aria-pressed="true"]::before { background: var(--selected); }
.toolbar-more[aria-expanded="true"] { color: var(--ink); }
.toolbar-more[aria-expanded="true"]::before { background: var(--pressed); }
.toolbar-button:active:not(:disabled)::before { background: var(--pressed); }
.toolbar-button:disabled { opacity: 0.35; }
.toolbar-button:focus-visible { outline: 2px solid var(--accent); outline-offset: -2px; }
.toolbar-icon { position: relative; width: clamp(18px, calc(18px * var(--text-scale, 1)), 24px); height: clamp(18px, calc(18px * var(--text-scale, 1)), 24px); display: block; flex: none; }
@media (prefers-reduced-motion: reduce) { .toolbar-button { transition: none; }
  .markdown [class*="arrived-"] { animation-timing-function: step-end; } }
`;

const head = `<!doctype html><html><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1, viewport-fit=cover">
<script>typeof window.ReactNativeWebView?.postMessage === "function" && window.ReactNativeWebView.postMessage(JSON.stringify({ kind: "head", at: Date.now() }));</script>
<style>${css}</style></head><body><div id="editor"></div>`;
const pageHtml = `${head}<script src="page.js"></script></body></html>`;

// Each asset's file name in assets/editor, then the name the page knows it by in the app's cache folder. The stems
// differ so Android's res/raw, which drops extensions, never sees two with the same name.
const assets = [
  { file: "index.html", target: "page.html", bytes: Buffer.from(pageHtml) },
  { file: "bundle.editorjs", target: "page.js", bytes: Buffer.from(script) },
  ...fonts.map((font) => ({ file: font.name, target: font.name, bytes: font.bytes })),
];
await rm(outDir, { recursive: true, force: true });
await mkdir(outDir, { recursive: true });
const androidStems = new Set();
const hash = createHash("sha256");
const lines = [];
for (const asset of assets) {
  const stem = `assets/editor/${asset.file}`
    .replace(/\.[^.]+$/u, "")
    .toLowerCase()
    .replace(/[^a-z0-9]/gu, "_");
  if (androidStems.has(stem)) throw new Error(`Duplicate Android raw resource stem: ${stem}`);
  androidStems.add(stem);
  await writeFile(join(outDir, asset.file), asset.bytes);
  hash.update(asset.target).update(asset.bytes);
  lines.push(
    `  { target: ${JSON.stringify(asset.target)}, module: require(${JSON.stringify(`../../assets/editor/${asset.file}`)}) as number },`,
  );
}
const version = hash.digest("hex").slice(0, 16);
await writeFile(
  resolve(root, "src/pages/editorAssets.generated.ts"),
  `// Generated by scripts/build-editor.mjs. Do not edit.
/** Names the folder the app copies these files to, so a new build never reads files an older one wrote. */
export const pageVersion = ${JSON.stringify(version)};
/** The page's files: page.html loads page.js and the body's Inter files from the same folder. */
export const editorAssets: readonly { readonly target: string; readonly module: number }[] = [
${lines.join("\n")}
];
`,
);
const fontBytes = fonts.reduce((sum, font) => sum + font.bytes.byteLength, 0);
console.log(
  `editor static assets: ${((pageHtml.length + script.length) / 1024).toFixed(0)} KiB, fonts ${(fontBytes / 1024).toFixed(0)} KiB in ${fonts.length} files (v=${version})`,
);
